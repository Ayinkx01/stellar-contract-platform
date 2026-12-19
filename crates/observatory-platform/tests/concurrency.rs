//! Deterministic multi-threaded tests for the platform rate limiter and job
//! queue. Threads start together behind a barrier, loops are small, and every
//! assertion is an invariant over public API results rather than timing.

use std::collections::BTreeSet;
use std::sync::{Arc, Barrier, Mutex};

use observatory_platform::{JobQueue, JobState, RateLimitConfig, RateLimiter};

const THREADS: usize = 8;

#[test]
fn concurrent_rate_limit_attempts_are_exactly_accounted() {
    const ATTEMPTS_PER_THREAD: usize = 16;
    const LIMIT: u32 = 25;

    let limiter = Arc::new(RateLimiter::new(RateLimitConfig {
        limit: LIMIT,
        window_secs: 60,
    }));
    let barrier = Arc::new(Barrier::new(THREADS));

    let workers: Vec<_> = (0..THREADS)
        .map(|_| {
            let limiter = Arc::clone(&limiter);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                (0..ATTEMPTS_PER_THREAD)
                    .map(|_| limiter.check("client:concurrent", 0))
                    .collect::<Vec<_>>()
            })
        })
        .collect();

    let decisions: Vec<_> = workers
        .into_iter()
        .flat_map(|worker| worker.join().expect("worker did not panic"))
        .collect();

    let attempted = THREADS * ATTEMPTS_PER_THREAD;
    assert_eq!(decisions.len(), attempted);

    let allowed: Vec<_> = decisions
        .iter()
        .filter(|decision| decision.allowed)
        .collect();
    let limited = decisions
        .iter()
        .filter(|decision| !decision.allowed)
        .count();
    assert_eq!(
        allowed.len() + limited,
        attempted,
        "every attempt is either accepted or rate limited"
    );
    assert_eq!(allowed.len(), LIMIT as usize);
    assert_eq!(limited, attempted - LIMIT as usize);
    assert!(decisions.iter().all(|decision| decision.limit == LIMIT));

    let mut remaining: Vec<u32> = allowed.iter().map(|decision| decision.remaining).collect();
    remaining.sort_unstable();
    assert_eq!(
        remaining,
        (0..LIMIT).collect::<Vec<_>>(),
        "each accepted request consumed one distinct slot"
    );
    assert!(decisions
        .iter()
        .filter(|decision| !decision.allowed)
        .all(|decision| decision.remaining == 0));
}

#[test]
fn concurrent_enqueue_with_a_shared_key_creates_one_job() {
    const ATTEMPTS_PER_THREAD: usize = 8;

    let queue = Arc::new(Mutex::new(JobQueue::new(4)));
    let barrier = Arc::new(Barrier::new(THREADS));

    let workers: Vec<_> = (0..THREADS)
        .map(|_| {
            let queue = Arc::clone(&queue);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                (0..ATTEMPTS_PER_THREAD)
                    .map(|_| {
                        queue
                            .lock()
                            .expect("job queue poisoned")
                            .enqueue("analysis", Some("shared-key"), None, 0)
                            .expect("enqueue succeeds")
                            .id
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect();

    let ids: BTreeSet<String> = workers
        .into_iter()
        .flat_map(|worker| worker.join().expect("worker did not panic"))
        .collect();

    assert_eq!(ids.len(), 1, "all threads observe the same job id");
    let queue = queue.lock().expect("job queue poisoned");
    assert_eq!(
        queue.jobs().len(),
        1,
        "idempotent enqueue must create exactly one job"
    );
    assert_eq!(queue.jobs()[0].id, *ids.iter().next().unwrap());
}

#[test]
fn concurrent_cancel_and_complete_never_overlap_for_a_job() {
    const JOBS: usize = 64;

    let queue = Arc::new(Mutex::new(JobQueue::new(JOBS)));
    let ids: Vec<String> = {
        let mut queue = queue.lock().expect("job queue poisoned");
        (0..JOBS)
            .map(|index| {
                queue
                    .enqueue("analysis", Some(&format!("job-key-{index}")), None, 1)
                    .expect("enqueue succeeds")
                    .id
            })
            .collect()
    };

    let barrier = Arc::new(Barrier::new(THREADS));
    let ids = Arc::new(ids);

    let mut workers = Vec::with_capacity(THREADS);
    for worker_index in 0..THREADS {
        let queue = Arc::clone(&queue);
        let barrier = Arc::clone(&barrier);
        let ids = Arc::clone(&ids);

        if worker_index % 2 == 0 {
            workers.push(std::thread::spawn(move || {
                barrier.wait();
                let mut cancelled = Vec::new();
                for id in ids.iter() {
                    if queue.lock().expect("job queue poisoned").cancel(id, 2) {
                        cancelled.push(id.clone());
                    }
                }
                (cancelled, Vec::new())
            }));
        } else {
            workers.push(std::thread::spawn(move || {
                barrier.wait();
                let mut completed = Vec::new();
                loop {
                    let job = {
                        let mut queue = queue.lock().expect("job queue poisoned");
                        let Some(job) = queue.start_next(3) else {
                            break;
                        };
                        assert!(queue.complete(&job.id, "ok", 4));
                        job.id
                    };
                    completed.push(job);
                }
                (Vec::new(), completed)
            }));
        }
    }

    let mut cancelled = BTreeSet::new();
    let mut completed = BTreeSet::new();
    for worker in workers {
        let (worker_cancelled, worker_completed) = worker.join().expect("worker did not panic");
        assert!(
            worker_cancelled
                .iter()
                .all(|id| cancelled.insert(id.clone())),
            "a job may only be cancelled once"
        );
        assert!(
            worker_completed
                .iter()
                .all(|id| completed.insert(id.clone())),
            "a job may only be completed once"
        );
    }

    let overlap: Vec<_> = cancelled.intersection(&completed).cloned().collect();
    assert!(
        overlap.is_empty(),
        "a job must never be both completed and cancelled: {overlap:?}"
    );

    let queue = queue.lock().expect("job queue poisoned");
    let jobs = queue.jobs();
    assert_eq!(jobs.len(), JOBS, "no job is lost or duplicated");
    for job in &jobs {
        match job.state {
            JobState::Succeeded => assert!(completed.contains(&job.id)),
            JobState::Cancelled => assert!(cancelled.contains(&job.id)),
            JobState::Queued | JobState::Running => {
                assert!(!completed.contains(&job.id));
                assert!(!cancelled.contains(&job.id));
            }
            JobState::Failed => panic!("job failure is not part of this race"),
        }
    }
}

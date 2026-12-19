//! In-process concurrent API handler tests for jobs: simultaneous submissions,
//! cancel races, and idempotent rejects/replays. Requests run behind a start
//! barrier and assertions check only public HTTP-level results and invariants.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Barrier};

use observatory_api::{Api, Request, Response};
use observatory_platform::{PlatformConfig, RateLimitConfig};
use serde_json::{json, Value};

const THREADS: usize = 8;

fn test_api() -> Arc<Api> {
    let config = PlatformConfig {
        require_auth: false,
        rate_limit: RateLimitConfig {
            limit: 10_000,
            window_secs: 60,
        },
        ..PlatformConfig::default()
    };
    Arc::new(Api::new(config))
}

fn post_json(path: &str, body: Value) -> Request {
    let mut headers = BTreeMap::new();
    headers.insert("content-type".to_string(), "application/json".to_string());
    Request {
        method: "POST".to_string(),
        path: path.to_string(),
        query: None,
        headers,
        body: serde_json::to_vec(&body).expect("serialize request body"),
    }
}

fn get_query(path: &str, query: &str) -> Request {
    Request {
        method: "GET".to_string(),
        path: path.to_string(),
        query: Some(query.to_string()),
        headers: BTreeMap::new(),
        body: Vec::new(),
    }
}

fn with_header(mut request: Request, name: &str, value: &str) -> Request {
    request.headers.insert(name.to_string(), value.to_string());
    request
}

fn has_replay_header(response: &Response) -> bool {
    response
        .headers
        .iter()
        .any(|(name, value)| name == "Idempotency-Replayed" && value == "true")
}

fn job_id(response: &Response) -> String {
    let body: Value = serde_json::from_slice(&response.body).expect("JSON response body");
    body["data"]["id"]
        .as_str()
        .expect("job id in response")
        .to_string()
}

#[test]
fn simultaneous_job_submissions_create_every_job_exactly_once() {
    const JOBS_PER_THREAD: usize = 8;
    const TOTAL: usize = THREADS * JOBS_PER_THREAD;

    let api = test_api();
    let barrier = Arc::new(Barrier::new(THREADS));

    let workers: Vec<_> = (0..THREADS)
        .map(|_| {
            let api = Arc::clone(&api);
            let barrier = Arc::clone(&barrier);
            std::thread::spawn(move || {
                barrier.wait();
                (0..JOBS_PER_THREAD)
                    .map(|_| {
                        let request = post_json("/api/v1/jobs", json!({ "kind": "analysis" }));
                        api.handle(&request, "client", 10)
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect();

    let responses: Vec<Response> = workers
        .into_iter()
        .flat_map(|worker| worker.join().expect("worker did not panic"))
        .collect();

    assert_eq!(responses.len(), TOTAL);
    assert!(responses.iter().all(|response| response.status == 201));
    let ids: BTreeSet<String> = responses.iter().map(job_id).collect();
    assert_eq!(
        ids.len(),
        TOTAL,
        "every accepted submission is a unique job"
    );

    let listed = api.handle(&get_query("/api/v1/jobs", "limit=1000"), "client", 11);
    assert_eq!(listed.status, 200);
    let body: Value = serde_json::from_slice(&listed.body).expect("JSON list body");
    let items = body["data"]["items"].as_array().expect("items array");
    assert_eq!(items.len(), TOTAL, "no accepted job is lost from the queue");
    let listed_ids: BTreeSet<String> = items
        .iter()
        .map(|item| item["id"].as_str().expect("job id").to_string())
        .collect();
    assert_eq!(listed_ids, ids);
}

#[test]
fn concurrent_cancel_races_allow_exactly_one_winner_per_job() {
    const JOBS: usize = 16;

    let api = test_api();
    let ids: Vec<String> = (0..JOBS)
        .map(|_| {
            let response = api.handle(
                &post_json("/api/v1/jobs", json!({ "kind": "analysis" })),
                "client",
                20,
            );
            assert_eq!(response.status, 201);
            job_id(&response)
        })
        .collect();
    let ids = Arc::new(ids);
    let barrier = Arc::new(Barrier::new(THREADS));

    let workers: Vec<_> = (0..THREADS)
        .map(|_| {
            let api = Arc::clone(&api);
            let barrier = Arc::clone(&barrier);
            let ids = Arc::clone(&ids);
            std::thread::spawn(move || {
                barrier.wait();
                ids.iter()
                    .map(|id| {
                        let request = post_json("/api/v1/jobs/cancel", json!({ "id": id }));
                        let response = api.handle(&request, "client", 21);
                        (id.clone(), response.status)
                    })
                    .collect::<Vec<_>>()
            })
        })
        .collect();

    let outcomes: Vec<(String, u16)> = workers
        .into_iter()
        .flat_map(|worker| worker.join().expect("worker did not panic"))
        .collect();
    assert_eq!(outcomes.len(), JOBS * THREADS);

    let mut by_job: BTreeMap<String, (usize, usize)> = BTreeMap::new();
    for (id, status) in outcomes {
        let counts = by_job.entry(id).or_insert((0, 0));
        match status {
            200 => counts.0 += 1,
            400 => counts.1 += 1,
            other => panic!("unexpected cancel status {other}"),
        }
    }
    assert_eq!(by_job.len(), JOBS);
    for (id, (accepted, rejected)) in &by_job {
        assert_eq!(*accepted, 1, "job {id} must be cancelled exactly once");
        assert_eq!(
            *rejected,
            THREADS - 1,
            "duplicate cancels for job {id} must be rejected"
        );
    }

    let listed = api.handle(&get_query("/api/v1/jobs", "limit=1000"), "client", 22);
    assert_eq!(listed.status, 200);
    let body: Value = serde_json::from_slice(&listed.body).expect("JSON list body");
    let items = body["data"]["items"].as_array().expect("items array");
    assert_eq!(items.len(), JOBS);
    assert!(items
        .iter()
        .all(|item| item["state"].as_str() == Some("cancelled")));
}

#[test]
fn concurrent_replay_of_a_cached_idempotent_job_returns_the_same_response() {
    let api = test_api();
    let request = with_header(
        post_json("/api/v1/jobs", json!({ "kind": "analysis" })),
        "idempotency-key",
        "replay-key",
    );
    let first = api.handle(&request, "client", 30);
    assert_eq!(first.status, 201);
    assert!(!has_replay_header(&first));
    let first_body = first.body.clone();
    let first_id = job_id(&first);

    let barrier = Arc::new(Barrier::new(THREADS));
    let workers: Vec<_> = (0..THREADS)
        .map(|_| {
            let api = Arc::clone(&api);
            let barrier = Arc::clone(&barrier);
            let request = request.clone();
            std::thread::spawn(move || {
                barrier.wait();
                api.handle(&request, "client", 31)
            })
        })
        .collect();

    let responses: Vec<Response> = workers
        .into_iter()
        .map(|worker| worker.join().expect("worker did not panic"))
        .collect();

    for response in &responses {
        assert_eq!(response.status, 201);
        assert!(has_replay_header(response));
        assert_eq!(
            response.body, first_body,
            "replays must return the identical job response"
        );
        assert_eq!(job_id(response), first_id);
    }

    let listed = api.handle(&get_query("/api/v1/jobs", "limit=1000"), "client", 32);
    let body: Value = serde_json::from_slice(&listed.body).expect("JSON list body");
    assert_eq!(
        body["data"]["items"].as_array().expect("items array").len(),
        1,
        "replays must not enqueue additional jobs"
    );
}

#[test]
fn concurrent_cold_idempotent_submissions_return_identical_bodies() {
    let api = test_api();
    let request = with_header(
        post_json(
            "/api/v1/jobs",
            json!({ "kind": "analysis", "idempotency_key": "job-key" }),
        ),
        "idempotency-key",
        "request-key",
    );
    let barrier = Arc::new(Barrier::new(THREADS));

    let workers: Vec<_> = (0..THREADS)
        .map(|_| {
            let api = Arc::clone(&api);
            let barrier = Arc::clone(&barrier);
            let request = request.clone();
            std::thread::spawn(move || {
                barrier.wait();
                api.handle(&request, "client", 40)
            })
        })
        .collect();

    let responses: Vec<Response> = workers
        .into_iter()
        .map(|worker| worker.join().expect("worker did not panic"))
        .collect();

    let first = &responses[0];
    assert_eq!(first.status, 201);
    for response in &responses {
        assert_eq!(response.status, 201);
        assert_eq!(response.body, first.body);
    }

    let listed = api.handle(&get_query("/api/v1/jobs", "limit=1000"), "client", 41);
    let body: Value = serde_json::from_slice(&listed.body).expect("JSON list body");
    assert_eq!(
        body["data"]["items"].as_array().expect("items array").len(),
        1,
        "idempotent concurrent submissions must create one job"
    );
}

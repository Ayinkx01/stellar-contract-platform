# TypeScript client

Typed ESM client for the Observatory REST API. It uses the platform `fetch`,
`AbortController`, and `node:test`; it has no runtime or development
dependencies and needs Node 22.18 or newer (Node strips the TypeScript types at
runtime).

```ts
import { ObservatoryClient, ApiError } from "@stellar-observatory/client";

const client = new ObservatoryClient({
  baseUrl: "http://127.0.0.1:8080",
  apiKey: "sco_<id>_<secret>",
  timeoutMs: 10_000,
});

try {
  const report = await client.inspect(wasm, false);
  console.log(report.wasm.artifact_sha256);
  console.log(await client.compatibility(wasm, wasm, "strict"));
} catch (error) {
  if (error instanceof ApiError && error.code === "rate_limited") {
    // Back off and retry.
  }
  throw error;
}
```

Methods: `health`, `readiness`, `version`, `inspect`, `spec`, `diff`,
`compatibility`, `fingerprint`, and `security`. Each accepts an optional
`{ signal }` to cancel the request.

Operations, jobs, keys, webhooks, and audit events:

```ts
// Events (fixture parsing and filtering)
const events = await client.events(fixture, { type: "contract", limit: 50 });

// Jobs: create, list with cursor pagination, read, cancel
const job = await client.createJob({ kind: "analysis", idempotency_key: "k1" });
const firstPage = await client.listJobs({ limit: 20 });
const nextPage = await client.listJobs({
  limit: 20,
  cursor: firstPage.next_cursor ?? undefined,
});
const current = await client.getJob(job.id);
await client.cancelJob(job.id);

// API keys (admin): the plaintext key is returned once, at creation
const createdKey = await client.createKey({ role: "developer", label: "ci" });
const keys = await client.listKeys({ limit: 50 });
await client.revokeKey(createdKey.id);

// Webhooks: the signing secret is returned once, at creation
const createdHook = await client.createWebhook({
  url: "https://example.com/hook",
  events: ["analysis_completed"],
});
const hooks = await client.listWebhooks();
const hook = await client.getWebhook(createdHook.id);
await client.updateWebhook(createdHook.id, { active: false });
await client.deleteWebhook(createdHook.id);

// Audit events (admin), oldest first
const audit = await client.listAuditEvents({ limit: 100 });
```

List methods accept `{ limit, cursor }` and return a `Page<T>` with `items`,
`count`, `has_more`, and `next_cursor` (null when there are no more items).
`createKey` and `createWebhook` are the only calls that return `plaintext` and
`secret`; list, get, and update responses never include them, and the client
does not log request or response bodies.

## Idempotency and retries

Both are opt-in per request through the request options; clients start with a
single attempt per call.

```ts
// Caller-supplied key: sent as `Idempotency-Key` and reused on every retry of
// this logical request.
await client.createJob(
  { kind: "analysis" },
  { idempotencyKey: "job-2026-01-01", retry: true },
);

// Generate a fresh key with platform crypto (`crypto.randomUUID()`).
await client.createWebhook(
  { url: "https://example.com/hook", events: ["analysis_completed"] },
  { generateIdempotencyKey: true, retry: { maxAttempts: 4, baseDelayMs: 100 } },
);
```

- **Idempotency keys** apply to mutating requests (`POST`, `PATCH`, `DELETE`).
  Pass `idempotencyKey` (1-255 UTF-8 bytes) or
  `generateIdempotencyKey: true`; a generated key is created once per call and
  reused across retries. Supplying a key on a `GET` request is a
  `ConfigError`. See [the API idempotency rules](../../docs/API.md#idempotency):
  keys are scoped to the caller, cache only successful responses for 300
  seconds, and a changed request with the same key returns `409`.
- **Retries** are disabled by default. Enable with `retry: true` (or a
  `RetryOptions` object) on a request or as a client default (`new
  ObservatoryClient({ ..., retry })`); a per-request `retry: false` disables a
  client default.
- `429` and `5xx` responses and transport failures (including per-attempt
  timeouts) are retried up to `maxAttempts` (default `3`, bounded to `1..=10`).
  Delays use exponential backoff from `baseDelayMs` (default `200`) capped at
  `maxDelayMs` (default `2000`). A `Retry-After` header on a retryable response
  overrides the backoff delay and is capped at `maxRetryAfterMs` (default
  `30000`). Other `4xx` responses and decode errors are not retried.
- **Safe retrying**: `GET` methods are safe to retry. Mutating methods
  (`POST`, `PATCH`, `DELETE`) can create or change state, so for those supply an
  idempotency key (or `generateIdempotencyKey`) before enabling retry; enabling
  retry on a mutating call without a key is an explicit acceptance of possible
  duplicate work. The client reuses the same key across all attempts.
- Retries stop immediately when the caller aborts (`AbortError`) or when
  attempts are exhausted; after exhaustion the final `ApiError`,
  `TransportError`, or `TimeoutError` is propagated unchanged. Tests can inject
  `retry.sleep` to observe delays without real waits.

- **Authentication**: `apiKey` is sent as `X-API-Key`. The key is never logged.
- **Timeouts and cancellation**: `timeoutMs` defaults to 30 seconds. A
  timed-out request rejects with `TimeoutError`; a caller abort (an
  `AbortSignal` passed as `{ signal }`) rejects with `AbortError`. A signal
  that is already aborted rejects before any request is sent, aborting during
  the fetch or response body cancels it, and the client removes its abort
  listener and clears the timeout timer when the request settles. The client
  does not alter the signal's own reason.
- **Errors**: `ApiError` carries `status` and a typed `code` (`unauthorized`,
  `forbidden`, `rate_limited`, `wasm`, `rpc`, and so on). Transport, decode, and
  configuration failures use their own classes, all extending
  `ObservatoryError`.

The models in `src/models.ts` mirror the response shapes published in
`docs/schemas/` and the OpenAPI document.

## Tests

```bash
cd sdks/typescript
node --test
```

The tests use a loopback `node:http` mock and stubbed `fetch`, so they need no
network access and no real API instance. They cover probes, API-key auth, typed
error mapping, timeouts, caller aborts, idempotency keys, retries with injected
delays, and malformed responses.

## Example

```bash
node examples/inspect.ts http://127.0.0.1:8080 sco_... contract.wasm
```

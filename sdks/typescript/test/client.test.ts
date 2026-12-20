import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import test, { type TestContext } from "node:test";

import {
  AbortError,
  ApiError,
  ConfigError,
  DecodeError,
  ObservatoryClient,
  TimeoutError,
} from "../src/index.ts";

type Handler = (
  request: IncomingMessage,
  body: string,
  response: ServerResponse,
) => void;

async function startMock(
  t: TestContext,
  handler: Handler,
): Promise<{ url: string; requests: Array<{ headers: IncomingMessage["headers"]; body: string }> }> {
  const requests: Array<{ headers: IncomingMessage["headers"]; body: string }> = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      requests.push({ headers: request.headers, body });
      handler(request, body, response);
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${address.port}`, requests };
}

function envelope(kind: string, data: unknown): string {
  return JSON.stringify({
    schema_version: "1.0",
    kind,
    tool: "stellar-contract-platform",
    version: "0.1.0",
    data,
  });
}

function sendJson(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(body);
}

const wasmReport = {
  size_bytes: 8,
  version: 1,
  artifact_sha256: "a".repeat(64),
  type_count: 0,
  function_count: 0,
  table_count: 0,
  global_count: 0,
  memories: [],
  imports: [],
  exports: [],
  custom_sections: [],
  code_section_bytes: 0,
  has_contract_spec: false,
  contract_spec_bytes: null,
  truncated: false,
};

test("reads public probes and version", async (t) => {
  const mock = await startMock(t, (request, _body, response) => {
    switch (request.url) {
      case "/api/v1/health":
        sendJson(response, 200, envelope("health", { status: "ok" }));
        break;
      case "/api/v1/readiness":
        sendJson(
          response,
          200,
          envelope("readiness", { status: "ready", auth_required: true }),
        );
        break;
      case "/api/v1/version":
        sendJson(
          response,
          200,
          envelope("version", {
            tool: "stellar-contract-platform",
            version: "0.1.0",
            schema_version: "1.0",
            api_version: "v1",
          }),
        );
        break;
      default:
        sendJson(response, 404, JSON.stringify({ code: "not_found", message: "no" }));
    }
  });
  const client = new ObservatoryClient({ baseUrl: `${mock.url}/` });

  assert.equal((await client.health()).status, "ok");
  assert.equal((await client.readiness()).auth_required, true);
  assert.equal((await client.version()).api_version, "v1");
  assert.equal(client.baseUrl, mock.url);
});

test("sends the API key and typed inspect request", async (t) => {
  const mock = await startMock(t, (request, body, response) => {
    assert.equal(request.method, "POST");
    assert.equal(request.headers["x-api-key"], "test-key");
    assert.equal(request.headers["content-type"], "application/json");
    const parsed = JSON.parse(body) as {
      wasm_base64: string;
      security: boolean;
    };
    assert.equal(parsed.wasm_base64, "AGFzbQEAAAA=");
    assert.equal(parsed.security, true);
    sendJson(
      response,
      200,
      envelope("inspect", { wasm: wasmReport, interface: null, audit: null }),
    );
  });
  const client = new ObservatoryClient({ baseUrl: mock.url, apiKey: "test-key" });
  const wasm = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);

  const report = await client.inspect(wasm, true);
  assert.equal(report.wasm.version, 1);
  assert.equal(report.interface, null);
  assert.equal(mock.requests.length, 1);
});

test("maps stable API error codes to a typed error", async (t) => {
  const mock = await startMock(t, (_request, _body, response) => {
    sendJson(
      response,
      429,
      JSON.stringify({
        schema_version: "1.0",
        kind: "error",
        code: "rate_limited",
        message: "rate limit exceeded",
      }),
    );
  });
  const client = new ObservatoryClient({ baseUrl: mock.url });

  await assert.rejects(client.health(), (error: unknown) => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429);
    assert.equal(error.code, "rate_limited");
    assert.equal(error.message, "rate limit exceeded");
    return true;
  });
});

test("honours the configured timeout", async (t) => {
  const mock = await startMock(t, (_request, _body, response) => {
    setTimeout(() => sendJson(response, 200, envelope("health", {})), 500);
  });
  const client = new ObservatoryClient({ baseUrl: mock.url, timeoutMs: 25 });

  await assert.rejects(client.health(), (error: unknown) => {
    assert.ok(error instanceof TimeoutError);
    return true;
  });
});

test("honours a caller abort signal", async (t) => {
  const mock = await startMock(t, (_request, _body, response) => {
    setTimeout(() => sendJson(response, 200, envelope("health", {})), 500);
  });
  const client = new ObservatoryClient({ baseUrl: mock.url, timeoutMs: 5_000 });
  const controller = new AbortController();
  const pending = client.health({ signal: controller.signal });
  controller.abort();

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof AbortError);
    return true;
  });
});

test("rejects a pre-aborted signal without calling fetch", async () => {
  let calls = 0;
  const client = new ObservatoryClient({
    baseUrl: "http://127.0.0.1:1",
    fetch: (async () => {
      calls += 1;
      return new Response(envelope("health", { status: "ok" }));
    }) as typeof fetch,
  });
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    client.health({ signal: controller.signal }),
    (error: unknown) => error instanceof AbortError,
  );
  assert.equal(calls, 0);
});

test("mid-flight abort cancels fetch, rejects AbortError, and removes listeners", async () => {
  const controller = new AbortController();
  let fetchSignal: AbortSignal | undefined;
  const client = new ObservatoryClient({
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 5_000,
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch,
  });

  const pending = client.health({ signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  controller.abort();
  assert.equal(fetchSignal?.aborted, true);

  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof AbortError);
    assert.ok(!(error instanceof TimeoutError));
    return true;
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("timeout still rejects TimeoutError and removes caller listeners", async () => {
  const controller = new AbortController();
  let fetchSignal: AbortSignal | undefined;
  const client = new ObservatoryClient({
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 5,
    fetch: ((_input: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      });
    }) as typeof fetch,
  });

  await assert.rejects(client.health({ signal: controller.signal }), (error: unknown) => {
    assert.ok(error instanceof TimeoutError);
    assert.ok(!(error instanceof AbortError));
    return true;
  });
  assert.equal(fetchSignal?.aborted, true);
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("aborting while reading the response body rejects AbortError", async () => {
  const controller = new AbortController();
  const client = new ObservatoryClient({
    baseUrl: "http://127.0.0.1:1",
    timeoutMs: 5_000,
    fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const signal = init?.signal;
      return {
        ok: true,
        status: 200,
        text: () => {
          if (signal?.aborted) {
            return Promise.reject(new DOMException("aborted", "AbortError"));
          }
          return new Promise<string>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => reject(new DOMException("aborted", "AbortError")),
              { once: true },
            );
          });
        },
      } as Response;
    }) as typeof fetch,
  });

  const pending = client.health({ signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, (error: unknown) => {
    assert.ok(error instanceof AbortError);
    assert.ok(!(error instanceof TimeoutError));
    return true;
  });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("rejects a malformed envelope", async (t) => {
  const mock = await startMock(t, (_request, _body, response) => {
    sendJson(response, 200, "not json");
  });
  const client = new ObservatoryClient({ baseUrl: mock.url });

  await assert.rejects(client.health(), (error: unknown) => {
    assert.ok(error instanceof DecodeError);
    return true;
  });
});

test("covers events, jobs, keys, webhooks, and audit endpoints", async (t) => {
  const job = {
    id: "job-1",
    kind: "analysis",
    state: "queued",
    attempts: 0,
    max_attempts: 3,
    idempotency_key: "k1",
    created_at: 10,
    started_at: null,
    finished_at: null,
    error: null,
    result: null,
  };
  const hook = {
    id: "hook-1",
    url: "https://example.com/hook",
    events: ["analysis_completed"],
    active: true,
  };
  const key = {
    id: "key-1",
    role: "developer",
    scopes: null,
    label: "ci",
    revoked: false,
  };
  const mock = await startMock(t, (request, body, response) => {
    assert.equal(request.headers["x-api-key"], "secret-api-key");
    const url = new URL(request.url ?? "/", "http://localhost");
    const path = url.pathname;
    const method = request.method;
    const parsed = body ? (JSON.parse(body) as unknown) : undefined;
    if (path === "/api/v1/contracts/events" && method === "POST") {
      assert.deepEqual(parsed, {
        fixture: [{ type: "contract" }],
        type: "contract",
        limit: 2,
      });
      sendJson(
        response,
        200,
        envelope("events", [
          {
            contract_id: null,
            ledger: 1,
            tx_hash: null,
            event_type: "contract",
            topics: [],
            raw_topics: [],
            topic_symbols: [],
            data: "null",
            raw_data: "",
          },
        ]),
      );
    } else if (path === "/api/v1/jobs" && method === "POST") {
      assert.deepEqual(parsed, {
        kind: "analysis",
        idempotency_key: "k1",
        max_attempts: 4,
      });
      sendJson(response, 201, envelope("job", job));
    } else if (path === "/api/v1/jobs" && method === "GET" && url.searchParams.has("id")) {
      assert.equal(url.searchParams.get("id"), "job-1");
      sendJson(response, 200, envelope("job", job));
    } else if (path === "/api/v1/jobs" && method === "GET") {
      assert.equal(url.searchParams.get("limit"), "1");
      assert.equal(url.searchParams.get("cursor"), "Y3Vyc29y");
      sendJson(
        response,
        200,
        envelope("jobs", {
          items: [job],
          count: 1,
          has_more: false,
          next_cursor: null,
        }),
      );
    } else if (path === "/api/v1/jobs/cancel" && method === "POST") {
      assert.deepEqual(parsed, { id: "job-1" });
      sendJson(
        response,
        200,
        envelope("job_cancelled", { id: "job-1", cancelled: true }),
      );
    } else if (path === "/api/v1/keys" && method === "POST") {
      assert.deepEqual(parsed, {
        role: "developer",
        scopes: ["run_analysis"],
        label: "ci",
      });
      sendJson(
        response,
        201,
        envelope("api_key", {
          ...key,
          scopes: ["run_analysis"],
          plaintext: "sco_key_secret",
          note: "shown once",
        }),
      );
    } else if (path === "/api/v1/keys" && method === "GET") {
      assert.equal(url.searchParams.get("limit"), "5");
      sendJson(
        response,
        200,
        envelope("api_keys", {
          items: [key],
          count: 1,
          has_more: true,
          next_cursor: "NQ",
        }),
      );
    } else if (path === "/api/v1/keys/key-1" && method === "DELETE") {
      sendJson(
        response,
        200,
        envelope("api_key_revoked", { id: "key-1", revoked: true }),
      );
    } else if (path === "/api/v1/webhooks" && method === "POST") {
      assert.deepEqual(parsed, {
        url: "https://example.com/hook",
        events: ["analysis_completed"],
      });
      sendJson(
        response,
        201,
        envelope("webhook", { ...hook, secret: "whsec_secret" }),
      );
    } else if (path === "/api/v1/webhooks" && method === "GET") {
      sendJson(
        response,
        200,
        envelope("webhooks", {
          items: [hook],
          count: 1,
          has_more: false,
          next_cursor: null,
        }),
      );
    } else if (path === "/api/v1/webhooks/hook-1" && method === "GET") {
      sendJson(response, 200, envelope("webhook", hook));
    } else if (path === "/api/v1/webhooks/hook-1" && method === "PATCH") {
      assert.deepEqual(parsed, { active: false });
      sendJson(response, 200, envelope("webhook", { ...hook, active: false }));
    } else if (path === "/api/v1/webhooks/hook-1" && method === "DELETE") {
      sendJson(
        response,
        200,
        envelope("webhook_deleted", { id: "hook-1", deleted: true }),
      );
    } else if (path === "/api/v1/audit/events" && method === "GET") {
      assert.equal(url.searchParams.get("limit"), "10");
      sendJson(
        response,
        200,
        envelope("audit", {
          items: [
            {
              schema_version: "1.0",
              timestamp: 1,
              actor: "key-1",
              action: "key.create",
              resource: "key:key-1",
              outcome: "success",
              request_id: null,
            },
          ],
          count: 1,
          has_more: false,
          next_cursor: null,
        }),
      );
    } else {
      sendJson(
        response,
        404,
        JSON.stringify({ code: "not_found", message: "no" }),
      );
    }
  });
  const client = new ObservatoryClient({
    baseUrl: mock.url,
    apiKey: "secret-api-key",
  });

  const events = await client.events(
    [{ type: "contract" }],
    { type: "contract", limit: 2 },
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].event_type, "contract");

  const createdJob = await client.createJob({
    kind: "analysis",
    idempotency_key: "k1",
    max_attempts: 4,
  });
  assert.equal(createdJob.id, "job-1");
  const jobs = await client.listJobs({ limit: 1, cursor: "Y3Vyc29y" });
  assert.equal(jobs.items[0].id, "job-1");
  assert.equal(jobs.next_cursor, null);
  assert.equal((await client.getJob("job-1")).state, "queued");
  assert.equal((await client.cancelJob("job-1")).cancelled, true);

  const createdKey = await client.createKey({
    role: "developer",
    scopes: ["run_analysis"],
    label: "ci",
  });
  assert.equal(createdKey.plaintext, "sco_key_secret");
  const keys = await client.listKeys({ limit: 5 });
  assert.equal(keys.has_more, true);
  assert.equal(keys.next_cursor, "NQ");
  assert.equal((await client.revokeKey("key-1")).revoked, true);

  const createdHook = await client.createWebhook({
    url: "https://example.com/hook",
    events: ["analysis_completed"],
  });
  assert.equal(createdHook.secret, "whsec_secret");
  const hooks = await client.listWebhooks();
  assert.equal(hooks.items.length, 1);
  assert.equal((await client.getWebhook("hook-1")).active, true);
  assert.equal(
    (await client.updateWebhook("hook-1", { active: false })).active,
    false,
  );
  assert.equal((await client.deleteWebhook("hook-1")).deleted, true);

  const audit = await client.listAuditEvents({ limit: 10 });
  assert.equal(audit.items[0].action, "key.create");
  assert.equal(mock.requests.length, 14);
});

test("errors do not include request secrets", async (t) => {
  const mock = await startMock(t, (_request, _body, response) => {
    sendJson(
      response,
      400,
      JSON.stringify({
        schema_version: "1.0",
        kind: "error",
        code: "bad_request",
        message: "invalid key request",
      }),
    );
  });
  const client = new ObservatoryClient({
    baseUrl: mock.url,
    apiKey: "secret-api-key",
  });

  await assert.rejects(
    client.createKey({ role: "admin", label: "ci" }),
    (error: unknown) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.code, "bad_request");
      assert.equal(error.message, "invalid key request");
      const rendered = `${error.name}: ${error.message} ${JSON.stringify(error)}`;
      assert.ok(!rendered.includes("secret-api-key"));
      assert.ok(!rendered.includes("sco_"));
      return true;
    },
  );
});

test("rejects invalid configuration", () => {
  assert.throws(
    () => new ObservatoryClient({ baseUrl: "ftp://example.invalid" }),
    (error: unknown) => error instanceof ConfigError,
  );
  assert.throws(
    () => new ObservatoryClient({ baseUrl: "http://127.0.0.1", timeoutMs: 0 }),
    (error: unknown) => error instanceof ConfigError,
  );
});

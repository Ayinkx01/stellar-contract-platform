/**
 * Typed ESM client for the Stellar Contract Observatory REST API.
 *
 * Uses the platform `fetch` and `AbortController`, so it has no runtime
 * dependencies. Requests are bounded by a configurable timeout and callers can
 * pass their own `AbortSignal`. Redirects are followed by `fetch`; point the
 * client at a trusted Observatory instance.
 */

import {
  AbortError,
  ApiError,
  ConfigError,
  DecodeError,
  ObservatoryError,
  TimeoutError,
  TransportError,
  type ApiErrorCode,
} from "./errors.ts";
import type {
  ApiKeyCreated,
  ApiKeyRecord,
  ApiKeyRevoked,
  AuditEvent,
  AuditReport,
  CompatibilityAssessment,
  ContractSpec,
  CreateJobRequest,
  CreateKeyRequest,
  CreateWebhookRequest,
  ErrorReport,
  EventFilterOptions,
  EventRecord,
  FingerprintResponse,
  Health,
  InspectResponse,
  InterfaceDiff,
  Job,
  JobCancelled,
  Page,
  PageQuery,
  Readiness,
  Report,
  SpecResponse,
  SpecSummary,
  UpdateWebhookRequest,
  VersionInfo,
  WebhookCreated,
  WebhookDeleted,
  WebhookSubscription,
} from "./models.ts";

/** Default per-request timeout in milliseconds. */
export const DEFAULT_TIMEOUT_MS = 30_000;

/** Default retry policy values used when retry is enabled without overrides. */
export const DEFAULT_RETRY_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_BASE_DELAY_MS = 200;
export const DEFAULT_RETRY_MAX_DELAY_MS = 2_000;
export const DEFAULT_RETRY_MAX_AFTER_MS = 30_000;

/** Upper bound on configured retry attempts, including the first. */
export const MAX_RETRY_ATTEMPTS = 10;

/** Compatibility policy accepted by the compatibility endpoint. */
export type Policy = "strict" | "lenient";

export interface RetryOptions {
  /** Total attempts including the first; 1-10, defaults to 3. */
  maxAttempts?: number;
  /** Base delay in milliseconds before the first retry; defaults to 200. */
  baseDelayMs?: number;
  /** Cap on exponential backoff delays in milliseconds; defaults to 2000. */
  maxDelayMs?: number;
  /** Cap on `Retry-After` delays in milliseconds; defaults to 30000. */
  maxRetryAfterMs?: number;
  /** Override the delay function (useful for tests). */
  sleep?: (delayMs: number) => Promise<void>;
}

export interface ClientOptions {
  /** Base URL of the API, for example `http://127.0.0.1:8080`. */
  baseUrl: string;
  /** API key sent as `X-API-Key`. */
  apiKey?: string;
  /** Per-request timeout in milliseconds; defaults to 30 seconds. */
  timeoutMs?: number;
  /** Override `fetch` (useful for tests and non-standard runtimes). */
  fetch?: typeof fetch;
  /** Default retry policy; defaults to a single attempt. */
  retry?: boolean | RetryOptions;
}

export interface RequestOptions {
  /** Cancel the request. Aborting rejects with {@link AbortError}. */
  signal?: AbortSignal;
  /**
   * `Idempotency-Key` sent on mutating requests (POST, PATCH, DELETE).
   * Must be 1-255 UTF-8 bytes and is reused across retries of one request.
   */
  idempotencyKey?: string;
  /**
   * Generate a fresh `Idempotency-Key` for this mutating request when none is
   * supplied. Ignored when `idempotencyKey` is provided. Defaults to false.
   */
  generateIdempotencyKey?: boolean;
  /**
   * Retry 429/5xx responses and network failures for this request. Overrides
   * the client default. Defaults to a single attempt.
   */
  retry?: boolean | RetryOptions;
}

interface NormalizedRetryOptions {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  maxRetryAfterMs: number;
  sleep: (delayMs: number) => Promise<void>;
}

export class ObservatoryClient {
  readonly #baseUrl: string;
  readonly #apiKey?: string;
  readonly #timeoutMs: number;
  readonly #fetch: typeof fetch;
  readonly #retry: NormalizedRetryOptions | undefined;

  constructor(options: ClientOptions) {
    const baseUrl = options.baseUrl.replace(/\/+$/, "");
    if (!/^https?:\/\//.test(baseUrl)) {
      throw new ConfigError("baseUrl must start with http:// or https://");
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new ConfigError("timeoutMs must be greater than zero");
    }
    this.#retry = resolveRetryOptions(options.retry);
    this.#baseUrl = baseUrl;
    this.#apiKey = options.apiKey;
    this.#timeoutMs = timeoutMs;
    this.#fetch = options.fetch ?? fetch;
  }

  /** The configured base URL, without a trailing slash. */
  get baseUrl(): string {
    return this.#baseUrl;
  }

  health(options?: RequestOptions): Promise<Health> {
    return this.#request("health", "GET", "/api/v1/health", undefined, options);
  }

  readiness(options?: RequestOptions): Promise<Readiness> {
    return this.#request(
      "readiness",
      "GET",
      "/api/v1/readiness",
      undefined,
      options,
    );
  }

  version(options?: RequestOptions): Promise<VersionInfo> {
    return this.#request("version", "GET", "/api/v1/version", undefined, options);
  }

  inspect(
    wasm: Uint8Array,
    security = false,
    options?: RequestOptions,
  ): Promise<InspectResponse> {
    return this.#request(
      "inspect",
      "POST",
      "/api/v1/contracts/inspect",
      { wasm_base64: toBase64(wasm), security },
      options,
    );
  }

  spec(wasm: Uint8Array, options?: RequestOptions): Promise<SpecResponse> {
    return this.#request(
      "spec",
      "POST",
      "/api/v1/contracts/spec",
      { wasm_base64: toBase64(wasm) },
      options,
    );
  }

  diff(
    oldWasm: Uint8Array,
    newWasm: Uint8Array,
    options?: RequestOptions,
  ): Promise<InterfaceDiff> {
    return this.#request(
      "diff",
      "POST",
      "/api/v1/contracts/diff",
      {
        old_wasm_base64: toBase64(oldWasm),
        new_wasm_base64: toBase64(newWasm),
      },
      options,
    );
  }

  compatibility(
    oldWasm: Uint8Array,
    newWasm: Uint8Array,
    policy: Policy = "strict",
    options?: RequestOptions,
  ): Promise<CompatibilityAssessment> {
    return this.#request(
      "compat",
      "POST",
      "/api/v1/contracts/compatibility",
      {
        old_wasm_base64: toBase64(oldWasm),
        new_wasm_base64: toBase64(newWasm),
        policy,
      },
      options,
    );
  }

  fingerprint(
    wasm: Uint8Array,
    options?: RequestOptions,
  ): Promise<FingerprintResponse> {
    return this.#request(
      "fingerprint",
      "POST",
      "/api/v1/contracts/fingerprint",
      { wasm_base64: toBase64(wasm) },
      options,
    );
  }

  security(wasm: Uint8Array, options?: RequestOptions): Promise<AuditReport> {
    return this.#request(
      "security",
      "POST",
      "/api/v1/contracts/security",
      { wasm_base64: toBase64(wasm) },
      options,
    );
  }

  events(
    fixture: unknown,
    filter?: EventFilterOptions,
    options?: RequestOptions,
  ): Promise<EventRecord[]> {
    return this.#request(
      "events",
      "POST",
      "/api/v1/contracts/events",
      { fixture, ...filter },
      options,
    );
  }

  createJob(
    request: CreateJobRequest,
    options?: RequestOptions,
  ): Promise<Job> {
    return this.#request("job", "POST", "/api/v1/jobs", request, options);
  }

  listJobs(query?: PageQuery, options?: RequestOptions): Promise<Page<Job>> {
    return this.#request(
      "jobs",
      "GET",
      `/api/v1/jobs${queryString(query)}`,
      undefined,
      options,
    );
  }

  getJob(id: string, options?: RequestOptions): Promise<Job> {
    return this.#request(
      "job",
      "GET",
      `/api/v1/jobs${queryString({ id })}`,
      undefined,
      options,
    );
  }

  cancelJob(id: string, options?: RequestOptions): Promise<JobCancelled> {
    return this.#request(
      "job_cancelled",
      "POST",
      "/api/v1/jobs/cancel",
      { id },
      options,
    );
  }

  createKey(
    request: CreateKeyRequest,
    options?: RequestOptions,
  ): Promise<ApiKeyCreated> {
    return this.#request(
      "api_key",
      "POST",
      "/api/v1/keys",
      request,
      options,
    );
  }

  listKeys(
    query?: PageQuery,
    options?: RequestOptions,
  ): Promise<Page<ApiKeyRecord>> {
    return this.#request(
      "api_keys",
      "GET",
      `/api/v1/keys${queryString(query)}`,
      undefined,
      options,
    );
  }

  revokeKey(id: string, options?: RequestOptions): Promise<ApiKeyRevoked> {
    return this.#request(
      "api_key_revoked",
      "DELETE",
      `/api/v1/keys/${encodeURIComponent(id)}`,
      undefined,
      options,
    );
  }

  createWebhook(
    request: CreateWebhookRequest,
    options?: RequestOptions,
  ): Promise<WebhookCreated> {
    return this.#request(
      "webhook",
      "POST",
      "/api/v1/webhooks",
      request,
      options,
    );
  }

  listWebhooks(
    query?: PageQuery,
    options?: RequestOptions,
  ): Promise<Page<WebhookSubscription>> {
    return this.#request(
      "webhooks",
      "GET",
      `/api/v1/webhooks${queryString(query)}`,
      undefined,
      options,
    );
  }

  getWebhook(
    id: string,
    options?: RequestOptions,
  ): Promise<WebhookSubscription> {
    return this.#request(
      "webhook",
      "GET",
      `/api/v1/webhooks/${encodeURIComponent(id)}`,
      undefined,
      options,
    );
  }

  updateWebhook(
    id: string,
    request: UpdateWebhookRequest,
    options?: RequestOptions,
  ): Promise<WebhookSubscription> {
    return this.#request(
      "webhook",
      "PATCH",
      `/api/v1/webhooks/${encodeURIComponent(id)}`,
      request,
      options,
    );
  }

  deleteWebhook(id: string, options?: RequestOptions): Promise<WebhookDeleted> {
    return this.#request(
      "webhook_deleted",
      "DELETE",
      `/api/v1/webhooks/${encodeURIComponent(id)}`,
      undefined,
      options,
    );
  }

  listAuditEvents(
    query?: PageQuery,
    options?: RequestOptions,
  ): Promise<Page<AuditEvent>> {
    return this.#request(
      "audit",
      "GET",
      `/api/v1/audit/events${queryString(query)}`,
      undefined,
      options,
    );
  }

  async #request<T>(
    kind: string,
    method: "GET" | "POST" | "PATCH" | "DELETE",
    path: string,
    body: unknown,
    options?: RequestOptions,
  ): Promise<T> {
    const callerSignal = options?.signal;
    if (callerSignal?.aborted) {
      throw new AbortError();
    }

    const isMutating = method !== "GET";
    let idempotencyKey: string | undefined;
    if (isMutating) {
      if (options?.idempotencyKey !== undefined) {
        validateIdempotencyKey(options.idempotencyKey);
        idempotencyKey = options.idempotencyKey;
      } else if (options?.generateIdempotencyKey) {
        idempotencyKey = generateIdempotencyKey();
      }
    } else if (
      options?.idempotencyKey !== undefined ||
      options?.generateIdempotencyKey
    ) {
      throw new ConfigError(
        "idempotency keys are only supported on mutating requests",
      );
    }

    const retry =
      options?.retry !== undefined
        ? resolveRetryOptions(options.retry)
        : this.#retry;
    const maxAttempts = retry?.maxAttempts ?? 1;

    const headers: Record<string, string> = { accept: "application/json" };
    if (this.#apiKey !== undefined) {
      headers["x-api-key"] = this.#apiKey;
    }
    if (body !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (idempotencyKey !== undefined) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    for (let attempt = 1; ; attempt += 1) {
      if (callerSignal?.aborted) {
        throw new AbortError();
      }
      let response: Response;
      let text: string;
      try {
        ({ response, text } = await this.#attempt(
          method,
          path,
          headers,
          body,
          callerSignal,
        ));
      } catch (error) {
        if (
          retry === undefined ||
          attempt >= maxAttempts ||
          callerSignal?.aborted ||
          !isRetryableError(error)
        ) {
          throw error;
        }
        const delayMs = retryDelayMs(retry, attempt, undefined);
        await sleepWithSignal(delayMs, callerSignal, retry.sleep);
        continue;
      }

      if (!response.ok) {
        if (
          retry !== undefined &&
          attempt < maxAttempts &&
          isRetryableStatus(response.status)
        ) {
          const retryAfterMs = parseRetryAfter(
            response.headers.get("retry-after"),
          );
          const delayMs = retryDelayMs(retry, attempt, retryAfterMs);
          await sleepWithSignal(delayMs, callerSignal, retry.sleep);
          continue;
        }
        throw apiError(response.status, text);
      }

      return decodeEnvelope<T>(kind, text);
    }
  }

  async #attempt(
    method: string,
    path: string,
    headers: Record<string, string>,
    body: unknown,
    callerSignal: AbortSignal | undefined,
  ): Promise<{ response: Response; text: string }> {
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.#timeoutMs);
    const forwardAbort = () => controller.abort();
    callerSignal?.addEventListener("abort", forwardAbort, { once: true });
    try {
      const response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      return { response, text };
    } catch (error) {
      if (callerSignal?.aborted) {
        throw new AbortError();
      }
      if (timedOut) {
        throw new TimeoutError(this.#timeoutMs);
      }
      throw new TransportError(
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", forwardAbort);
    }
  }
}

function decodeEnvelope<T>(kind: string, text: string): T {
  let envelope: Report<T>;
  try {
    envelope = JSON.parse(text) as Report<T>;
  } catch (error) {
    throw new DecodeError(
      `invalid JSON response: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (envelope === null || typeof envelope !== "object") {
    throw new DecodeError("response was not a report envelope");
  }
  if (envelope.kind !== kind) {
    throw new DecodeError(`expected kind \`${kind}\`, got \`${envelope.kind}\``);
  }
  return envelope.data;
}

function resolveRetryOptions(
  value: boolean | RetryOptions | undefined,
): NormalizedRetryOptions | undefined {
  if (value === undefined || value === false) {
    return undefined;
  }
  const options: RetryOptions = value === true ? {} : value;
  const maxAttempts = options.maxAttempts ?? DEFAULT_RETRY_MAX_ATTEMPTS;
  if (
    !Number.isInteger(maxAttempts) ||
    maxAttempts < 1 ||
    maxAttempts > MAX_RETRY_ATTEMPTS
  ) {
    throw new ConfigError(
      `retry.maxAttempts must be an integer between 1 and ${MAX_RETRY_ATTEMPTS}`,
    );
  }
  const baseDelayMs = nonNegativeDelay(
    "retry.baseDelayMs",
    options.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const maxDelayMs = nonNegativeDelay(
    "retry.maxDelayMs",
    options.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
  );
  const maxRetryAfterMs = nonNegativeDelay(
    "retry.maxRetryAfterMs",
    options.maxRetryAfterMs ?? DEFAULT_RETRY_MAX_AFTER_MS,
  );
  const sleep = options.sleep ?? defaultSleep;
  if (typeof sleep !== "function") {
    throw new ConfigError("retry.sleep must be a function");
  }
  return { maxAttempts, baseDelayMs, maxDelayMs, maxRetryAfterMs, sleep };
}

function nonNegativeDelay(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new ConfigError(`${name} must be a non-negative finite number`);
  }
  return value;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

function isRetryableError(error: unknown): boolean {
  return error instanceof TransportError || error instanceof TimeoutError;
}

function retryDelayMs(
  retry: NormalizedRetryOptions,
  attempt: number,
  retryAfterMs: number | undefined,
): number {
  if (retryAfterMs !== undefined) {
    return Math.min(Math.max(0, retryAfterMs), retry.maxRetryAfterMs);
  }
  const backoff =
    retry.baseDelayMs * 2 ** Math.min(attempt - 1, MAX_RETRY_ATTEMPTS);
  return Math.min(backoff, retry.maxDelayMs);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed === "") {
    return undefined;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) ? seconds * 1000 : undefined;
  }
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) {
    return undefined;
  }
  return Math.max(0, date - Date.now());
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function sleepWithSignal(
  delayMs: number,
  signal: AbortSignal | undefined,
  sleep: (delayMs: number) => Promise<void>,
): Promise<void> {
  if (signal?.aborted) {
    throw new AbortError();
  }
  if (delayMs > 0) {
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        sleep(delayMs),
        new Promise<never>((_resolve, reject) => {
          if (signal === undefined) {
            return;
          }
          onAbort = () => reject(new AbortError());
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort !== undefined) {
        signal?.removeEventListener("abort", onAbort);
      }
    }
  }
  if (signal?.aborted) {
    throw new AbortError();
  }
}

function validateIdempotencyKey(key: string): void {
  if (typeof key !== "string") {
    throw new ConfigError("idempotencyKey must be a string");
  }
  const length = new TextEncoder().encode(key).length;
  if (length < 1 || length > 255) {
    throw new ConfigError("idempotencyKey must be 1-255 bytes");
  }
}

function generateIdempotencyKey(): string {
  const cryptoApi = globalThis.crypto;
  if (typeof cryptoApi?.randomUUID === "function") {
    return cryptoApi.randomUUID();
  }
  if (typeof cryptoApi?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    cryptoApi.getRandomValues(bytes);
    let hex = "";
    for (const byte of bytes) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  }
  throw new ConfigError(
    "no platform crypto is available to generate an idempotency key",
  );
}

function queryString(
  params: Record<string, string | number | undefined> | undefined,
): string {
  if (params === undefined) {
    return "";
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      search.set(key, String(value));
    }
  }
  const query = search.toString();
  return query ? `?${query}` : "";
}

function apiError(status: number, text: string): ObservatoryError {
  let body: Partial<ErrorReport> = {};
  try {
    body = JSON.parse(text) as Partial<ErrorReport>;
  } catch {
    return new ApiError(status, "unknown", text);
  }
  if (typeof body.code !== "string" || typeof body.message !== "string") {
    return new ApiError(status, "unknown", text);
  }
  return new ApiError(
    status,
    body.code as ApiErrorCode,
    body.message,
    body.rpc_kind,
    body.rpc_code,
  );
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return btoa(binary);
}

export type {
  ApiKeyCreated,
  ApiKeyRecord,
  ApiKeyRevoked,
  AuditEvent,
  AuditReport,
  CompatibilityAssessment,
  ContractSpec,
  CreateJobRequest,
  CreateKeyRequest,
  CreateWebhookRequest,
  EventFilterOptions,
  EventRecord,
  FingerprintResponse,
  Health,
  InspectResponse,
  InterfaceDiff,
  Job,
  JobCancelled,
  JobState,
  Page,
  PageQuery,
  Permission,
  Readiness,
  Role,
  SpecResponse,
  SpecSummary,
  UpdateWebhookRequest,
  VersionInfo,
  WebhookCreated,
  WebhookDeleted,
  WebhookEventName,
  WebhookSubscription,
};
export type { ApiErrorCode };
export {
  AbortError,
  ApiError,
  ConfigError,
  DecodeError,
  ObservatoryError,
  TimeoutError,
  TransportError,
};

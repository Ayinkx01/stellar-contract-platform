/**
 * Response models matching the Observatory OpenAPI document and the published
 * JSON Schemas under `docs/schemas/`.
 */

/** Versioned report envelope wrapping every successful response. */
export interface Report<T> {
  schema_version: string;
  kind: string;
  tool: string;
  version: string;
  data: T;
}

/** Error envelope. */
export interface ErrorReport {
  schema_version: string;
  kind: "error";
  code: string;
  message: string;
  rpc_kind?: string;
  rpc_code?: number;
}

export interface Health {
  status: string;
}

export interface Readiness {
  status: string;
  auth_required: boolean;
}

export interface VersionInfo {
  tool: string;
  version: string;
  schema_version: string;
  api_version: string;
}

export interface MemoryInfo {
  initial_pages: number;
  maximum_pages: number | null;
  shared: boolean;
}

export interface ImportInfo {
  module: string;
  name: string;
  kind: string;
}

export interface ExportInfo {
  name: string;
  kind: string;
}

export interface CustomSectionInfo {
  name: string;
  size: number;
}

export interface WasmReport {
  size_bytes: number;
  version: number;
  artifact_sha256: string;
  type_count: number;
  function_count: number;
  table_count: number;
  global_count: number;
  memories: MemoryInfo[];
  imports: ImportInfo[];
  exports: ExportInfo[];
  custom_sections: CustomSectionInfo[];
  code_section_bytes: number;
  has_contract_spec: boolean;
  contract_spec_bytes: number | null;
  truncated: boolean;
}

export type SpecType =
  | "val"
  | "bool"
  | "void"
  | "error"
  | "u32"
  | "i32"
  | "u64"
  | "i64"
  | "timepoint"
  | "duration"
  | "u128"
  | "i128"
  | "u256"
  | "i256"
  | "bytes"
  | "string"
  | "symbol"
  | "address"
  | "muxed_address"
  | { option: SpecType }
  | { result: { ok: SpecType; error: SpecType } }
  | { vec: SpecType }
  | { map: { key: SpecType; value: SpecType } }
  | { tuple: SpecType[] }
  | { bytes_n: { bytes: number } }
  | { udt: { name: string } };

export interface SpecParam {
  name: string;
  doc: string;
  ty: SpecType;
}

export interface SpecFunction {
  name: string;
  doc: string;
  inputs: SpecParam[];
  outputs: SpecType[];
}

export interface SpecField {
  name: string;
  doc: string;
  ty: SpecType;
}

export interface SpecStruct {
  name: string;
  doc: string;
  fields: SpecField[];
}

export interface SpecUnionCase {
  name: string;
  doc: string;
  types: SpecType[];
}

export interface SpecUnion {
  name: string;
  doc: string;
  cases: SpecUnionCase[];
}

export interface SpecEnumCase {
  name: string;
  value: number;
}

export interface SpecEnum {
  name: string;
  doc: string;
  cases: SpecEnumCase[];
}

export interface SpecEventParam {
  name: string;
  ty: SpecType;
  location: string;
}

export interface SpecEvent {
  name: string;
  doc: string;
  prefix_topics: string[];
  params: SpecEventParam[];
  data_format: string;
}

export interface ContractSpec {
  functions: SpecFunction[];
  structs: SpecStruct[];
  unions: SpecUnion[];
  enums: SpecEnum[];
  error_enums: SpecEnum[];
  events: SpecEvent[];
}

export interface SpecIssue {
  severity: "info" | "warning" | "error";
  message: string;
}

export interface SpecSummary {
  functions: number;
  structs: number;
  unions: number;
  enums: number;
  error_enums: number;
  events: number;
  issues: SpecIssue[];
}

export interface ContractInterface {
  schema_version: string;
  functions: SpecFunction[];
  structs: SpecStruct[];
  unions: SpecUnion[];
  enums: SpecEnum[];
  error_enums: SpecEnum[];
  events: SpecEvent[];
}

export type AuditStatus = "PASS" | "WARN" | "ERROR";

export interface Finding {
  id: string;
  severity: "WARN" | "ERROR";
  message: string;
  path: string | null;
  experimental: boolean;
}

export interface AuditReport {
  status: AuditStatus;
  findings: Finding[];
}

export interface InspectResponse {
  wasm: WasmReport;
  interface: ContractInterface | null;
  audit: AuditReport | null;
}

export interface SpecResponse {
  spec: ContractSpec;
  summary: SpecSummary;
}

export interface FingerprintResponse {
  artifact_sha256: string;
  interface_sha256: string | null;
}

export type ChangeSeverity = "informational" | "non_breaking" | "breaking";

export interface Change {
  kind: string;
  severity: ChangeSeverity;
  path: string;
  detail: string;
  old: string | null;
  new: string | null;
}

export interface DiffSummary {
  total: number;
  breaking: number;
  non_breaking: number;
  informational: number;
  /** Counts per change kind; an absent kind is zero. */
  by_kind: Partial<Record<string, number>>;
}

export interface InterfaceDiff {
  changes: Change[];
  summary: DiffSummary;
}

export type CompatibilityStatus = "compatible" | "incompatible" | "unknown";

export interface CompatibilityPolicy {
  function_removal_is_breaking: boolean;
  signature_change_is_breaking: boolean;
  type_removal_is_breaking: boolean;
  type_change_is_breaking: boolean;
  event_removal_is_breaking: boolean;
  event_change_is_breaking: boolean;
}

export interface CompatibilityReason {
  breaking: boolean;
  path: string;
  message: string;
}

export interface CompatibilityAssessment {
  status: CompatibilityStatus;
  policy: CompatibilityPolicy;
  reasons: CompatibilityReason[];
  diff: InterfaceDiff;
}

/** One page of a cursor-paginated list response. */
export interface Page<T> {
  items: T[];
  count: number;
  has_more: boolean;
  /** Opaque cursor for the next page, or null when there are no more items. */
  next_cursor: string | null;
}

/** Query parameters shared by every paginated list endpoint. */
export interface PageQuery {
  /** Page size, 1-1000; the server default is 100. */
  limit?: number;
  /** Opaque cursor from a previous page's `next_cursor`. */
  cursor?: string;
}

export interface EventRecord {
  contract_id: string | null;
  ledger: number | null;
  tx_hash: string | null;
  event_type: string;
  topics: string[];
  raw_topics: string[];
  topic_symbols: string[];
  data: string;
  raw_data: string;
}

export interface EventFilterOptions {
  contract?: string;
  topic?: string;
  /** Event type: `system`, `contract`, or `diagnostic`. */
  type?: string;
  /** Maximum number of events, 1-1000; defaults to 100. */
  limit?: number;
}

export type JobState =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled";

export interface Job {
  id: string;
  kind: string;
  state: JobState;
  attempts: number;
  max_attempts: number;
  idempotency_key: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
  result: string | null;
}

export interface CreateJobRequest {
  kind: string;
  idempotency_key?: string;
  /** Attempt budget, 1-10. */
  max_attempts?: number;
}

export interface JobCancelled {
  id: string;
  cancelled: boolean;
}

export type Role = "viewer" | "developer" | "maintainer" | "admin";

export type Permission =
  | "read_health"
  | "read_version"
  | "run_analysis"
  | "manage_webhooks"
  | "manage_keys";

export interface ApiKeyRecord {
  id: string;
  role: Role;
  scopes?: Permission[] | null;
  label: string;
  revoked: boolean;
}

export interface CreateKeyRequest {
  role: Role;
  scopes?: Permission[];
  label: string;
}

/** Returned once at key creation; `plaintext` is never retrievable again. */
export interface ApiKeyCreated {
  id: string;
  role: Role;
  scopes: Permission[] | null;
  label: string;
  plaintext: string;
  note: string;
}

export interface ApiKeyRevoked {
  id: string;
  revoked: boolean;
}

export type WebhookEventName =
  | "analysis_completed"
  | "analysis_failed"
  | "deployment_verified";

export interface WebhookSubscription {
  id: string;
  url: string;
  events: WebhookEventName[];
  active: boolean;
}

/** Returned once at webhook creation; `secret` is never listed again. */
export interface WebhookCreated extends WebhookSubscription {
  secret: string;
}

export interface CreateWebhookRequest {
  url: string;
  events: WebhookEventName[];
}

export interface UpdateWebhookRequest {
  url?: string;
  events?: WebhookEventName[];
  active?: boolean;
}

export interface WebhookDeleted {
  id: string;
  deleted: boolean;
}

export interface AuditEvent {
  schema_version: string;
  timestamp: number;
  actor: string | null;
  action: string;
  resource: string;
  outcome: string;
  request_id: string | null;
}

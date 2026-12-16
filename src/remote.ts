/**
 * Client for a hosted decisions service: an organization configured with
 * `mode = "remote"`. The CLI resolves every file locally and sends only the
 * packet; this module owns the HTTP wire contract (docs/interface-v2.md,
 * "Remote organizations"), bearer tokens, the single reactive 401 refresh,
 * and the mapping of HTTP failures onto the existing error categories.
 *
 * Error messages never include a response body: a server error that echoes
 * request text must not reach stderr, envelopes, or local logs.
 */
import { authenticationRequired, getAccessToken, type AuthDeps, type RemoteOrg } from "./auth.ts";
import type { BindingMeta } from "./bind.ts";
import { capabilities } from "./capabilities.ts";
import { isRemoteOrg, type Config, type RemoteOrgConfig } from "./config.ts";
import { DecideError, EXIT_CODES, type ErrorCategory } from "./errors.ts";
import { requestNotSent } from "./http.ts";
import type { LogEntry } from "./log.ts";
import { resolveOrg, type Route, type RouteRequest } from "./route.ts";
import { restoreBindingFiles, type ExtractEnvelope } from "./service.ts";
import { resourceMatches } from "./oauth-discovery.ts";
import { readTokenFile } from "./token-store.ts";
import type { ProviderLimits } from "./validate.ts";

/** The hosted service's evaluation budget; larger deadlines are refused locally. */
export const REMOTE_MAX_DEADLINE_MS = 90_000;
/** Added to deadline_ms for the HTTP timeout, covering shadow completion and server-side logging. */
export const REMOTE_DEADLINE_HEADROOM_MS = 30_000;
/** HTTP timeout for evidence-free calls (route, feedback). */
export const REMOTE_METADATA_TIMEOUT_MS = 10_000;
/** Most `type: "text"` fields a remote extraction may request. */
export const REMOTE_MAX_TEXT_FIELDS = 16;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RETRY_AFTER_MS = 60_000;
/** A server log timestamp further ahead of the local clock than this is replaced by the local time. */
export const REMOTE_MAX_CLOCK_SKEW_MS = 5 * 60_000;
/** RFC 3339 / ISO-8601 date-time with a zone, as `Date.prototype.toISOString` writes it. */
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
/** C0 controls, DEL, and C1 controls. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;

/** Remove control characters from server-provided text before it is printed or logged. */
export function stripControlCharacters(text: string): string {
  return text.replace(CONTROL_CHARACTERS, "");
}

/** How a response is tied to the local configuration: the configured org name and the local clock. */
export type RemoteResponseContext = {
  /** The configured remote organization name; replaces any org the server reports. */
  readonly org?: string;
  /** Local wall clock in epoch ms. Default Date.now(). */
  readonly now?: number;
};

export type RemoteDeps = {
  /** fetch for calls to the decisions service (and token refresh, unless `auth.fetch` is set). */
  readonly fetch?: typeof fetch;
  readonly auth?: AuthDeps;
  /** Overrides REMOTE_DEADLINE_HEADROOM_MS (tests). */
  readonly headroomMs?: number;
};

/** A non-2xx answer from the service, mapped to a category. Carries no response text. */
export class RemoteHttpError extends DecideError {
  readonly status: number;
  /** Parsed Retry-After, capped at 60 s, when the service sent one. */
  readonly retryAfterMs: number | undefined;
  constructor(
    category: ErrorCategory,
    message: string,
    status: number,
    options: { readonly outcomeUnknown?: boolean; readonly retryAfterMs?: number | undefined } = {},
  ) {
    super(category, message, { outcomeUnknown: options.outcomeUnknown ?? false });
    this.name = "RemoteHttpError";
    this.status = status;
    this.retryAfterMs = options.retryAfterMs;
  }
}

/** `POST /v2/eval` body. Bound text is already inside `request.state`; bindings carry metadata only. */
export type RemoteEvalBody = {
  readonly request: unknown;
  readonly set_toml?: string;
  readonly profiles_toml?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly deadline_ms: number;
  readonly bindings_meta: readonly BindingMeta[];
};

/** `POST /v2/extract` body. */
export type RemoteExtractBody = {
  readonly request: unknown;
  readonly provider?: string;
  readonly model?: string;
  readonly deadline_ms: number;
};

/** A public v2 evaluation envelope as returned by the service (bindings are metadata only). */
export type RemoteEnvelope = Readonly<Record<string, unknown>> & {
  readonly decision_id: string;
  readonly org: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly bindings: readonly BindingMeta[];
  readonly warnings: readonly string[];
  readonly error: { readonly category: ErrorCategory; readonly message: string } | null;
  readonly outcome_unknown: boolean;
};

export type RemoteEvalResult = {
  readonly envelope: RemoteEnvelope;
  /** The primary entry and every shadow entry, all sharing envelope.decision_id. */
  readonly logEntries: readonly LogEntry[];
};

/** v2 route JSON: {org, provider, model, reason, kind?}. */
export type RemoteRoute = Readonly<Record<string, unknown>> & {
  readonly org: string;
  readonly provider: string;
  readonly model: string;
};

/** Outcome feedback or a per-question label, as `decide feedback` records it locally. */
export type RemoteFeedbackBody =
  | { readonly decision_id: string; readonly expected: string; readonly note?: string }
  | {
      readonly decision_id: string;
      readonly question: string;
      readonly label: boolean | string | number | null;
      readonly source: string;
      readonly request_sha256: string;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isCategory(value: unknown): value is ErrorCategory {
  return typeof value === "string" && Object.hasOwn(EXIT_CODES, value);
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function malformed(what: string): DecideError {
  return new DecideError("invalid_response", `remote service returned a malformed ${what}`, { outcomeUnknown: true });
}

/** Refuse deadlines above the remote evaluation budget (exit 2). */
export function checkRemoteDeadline(deadlineMs: number): void {
  if (deadlineMs > REMOTE_MAX_DEADLINE_MS) {
    throw new DecideError(
      "invalid_input",
      `--deadline-ms must be at most ${REMOTE_MAX_DEADLINE_MS} for a remote organization (the service's evaluation budget)`,
    );
  }
}

/** Refuse remote extractions with more than 16 top-level `type: "text"` fields (exit 2). */
export function checkRemoteTextFields(request: unknown): void {
  const fields = isRecord(request) && isRecord(request.fields) ? request.fields : {};
  const count = Object.values(fields).filter((spec) => isRecord(spec) && spec.type === "text").length;
  if (count > REMOTE_MAX_TEXT_FIELDS) {
    throw new DecideError(
      "invalid_input",
      `a remote extraction allows at most ${REMOTE_MAX_TEXT_FIELDS} type "text" fields; this request has ${count}`,
    );
  }
}

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const seconds = Number(value);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - now;
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(Math.max(0, Math.round(ms)), MAX_RETRY_AFTER_MS);
}

type HttpReply = { readonly status: number; readonly text: string; readonly retryAfter: string | null };

export class RemoteClient {
  readonly org: RemoteOrgConfig;
  private readonly deps: RemoteDeps;
  /** The one reactive refresh this client (one command) may make. */
  private reactive: { readonly rejected: string; readonly token: Promise<string> } | undefined;

  constructor(org: RemoteOrgConfig, deps: RemoteDeps = {}) {
    this.org = org;
    this.deps = deps;
  }

  private authOrg(): RemoteOrg {
    return { name: this.org.name, url: this.org.url, tokenFile: this.org.tokenFile };
  }

  private authDeps(): AuthDeps {
    return { ...(this.deps.fetch === undefined ? {} : { fetch: this.deps.fetch }), ...this.deps.auth };
  }

  /** HTTP timeout for a call that runs an evaluation with this deadline. */
  timeoutFor(deadlineMs: number): number {
    return deadlineMs + (this.deps.headroomMs ?? REMOTE_DEADLINE_HEADROOM_MS);
  }

  /** `GET /v2/route`: evidence-free. */
  async route(query: { readonly provider?: string; readonly model?: string }): Promise<RemoteRoute> {
    const json = await this.call("GET", "/v2/route", { query, timeoutMs: REMOTE_METADATA_TIMEOUT_MS });
    if (!isRecord(json) || typeof json.org !== "string" || typeof json.provider !== "string" || typeof json.model !== "string") {
      throw new DecideError("invalid_response", "remote service returned a malformed route");
    }
    return json as RemoteRoute;
  }

  async eval(body: RemoteEvalBody): Promise<RemoteEvalResult> {
    const json = await this.call("POST", "/v2/eval", { body, timeoutMs: this.timeoutFor(body.deadline_ms) });
    return parseEvalResponse(json, { org: this.org.name, now: Date.now() });
  }

  async extract(body: RemoteExtractBody): Promise<ExtractEnvelope> {
    const json = await this.call("POST", "/v2/extract", { body, timeoutMs: this.timeoutFor(body.deadline_ms) });
    return parseExtractResponse(json, { org: this.org.name });
  }

  async feedback(body: RemoteFeedbackBody): Promise<void> {
    await this.call("POST", "/v2/feedback", { body, timeoutMs: REMOTE_METADATA_TIMEOUT_MS });
  }

  /**
   * One authenticated call. On HTTP 401 the client refreshes once for the
   * rejected token (shared by concurrent calls of the same command) and retries
   * once; a second 401 is the exit-3 authentication error.
   */
  async call(
    method: "GET" | "POST",
    path: string,
    options: {
      readonly query?: Readonly<Record<string, string | undefined>>;
      readonly body?: unknown;
      readonly timeoutMs: number;
    },
  ): Promise<unknown> {
    const url = new URL(`${this.org.url}${path}`);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value);
    }
    let token = await getAccessToken(this.authOrg(), {}, this.authDeps());
    let reply = await this.send(method, url.href, path, token, options.body, options.timeoutMs);
    if (reply.status === 401) {
      token = await this.reactiveRefresh(token);
      reply = await this.send(method, url.href, path, token, options.body, options.timeoutMs);
      if (reply.status === 401) throw authenticationRequired(this.org.name);
    }
    if (reply.status < 200 || reply.status > 299) throw this.statusError(reply, method, path);
    try {
      return JSON.parse(reply.text) as unknown;
    } catch (error) {
      throw new DecideError("invalid_response", `remote service returned a non-JSON response to ${method} ${path}`, {
        cause: error,
        outcomeUnknown: method === "POST",
      });
    }
  }

  private reactiveRefresh(rejected: string): Promise<string> {
    if (this.reactive === undefined) {
      this.reactive = { rejected, token: getAccessToken(this.authOrg(), { rejectedAccessToken: rejected }, this.authDeps()) };
    } else if (this.reactive.rejected !== rejected) {
      // The refreshed token was rejected too: refresh at most once per command.
      return Promise.reject(authenticationRequired(this.org.name));
    }
    return this.reactive.token;
  }

  private async send(
    method: "GET" | "POST",
    url: string,
    path: string,
    token: string,
    body: unknown,
    timeoutMs: number,
  ): Promise<HttpReply> {
    const signal = AbortSignal.timeout(timeoutMs);
    const unknown = method === "POST";
    const timedOut = (cause: unknown): DecideError =>
      new DecideError("deadline", `remote service did not answer ${method} ${path} within ${timeoutMs} ms`, {
        cause,
        outcomeUnknown: unknown,
      });
    let response: Response;
    try {
      response = await (this.deps.fetch ?? fetch)(url, {
        method,
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw timedOut(error);
      if (requestNotSent(error)) {
        throw new DecideError("unavailable", `could not reach the remote service for org "${this.org.name}"`, { cause: error });
      }
      throw new DecideError("unavailable", `connection to the remote service failed after ${method} ${path} may have been sent`, {
        cause: error,
        outcomeUnknown: unknown,
      });
    }
    let text: string;
    try {
      const bytes = await response.bytes();
      if (bytes.byteLength > MAX_RESPONSE_BYTES) {
        throw new DecideError("invalid_response", `remote service response exceeds ${MAX_RESPONSE_BYTES} bytes`, {
          outcomeUnknown: unknown,
        });
      }
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
      if (error instanceof DecideError) throw error;
      if (signal.aborted) throw timedOut(error);
      throw new DecideError("invalid_response", "remote service response could not be read", {
        cause: error,
        outcomeUnknown: unknown,
      });
    }
    return { status: response.status, text, retryAfter: response.headers.get("retry-after") };
  }

  private statusError(reply: HttpReply, method: string, path: string): RemoteHttpError {
    const { status } = reply;
    const where = `${method} ${path}`;
    const unknown = method === "POST";
    // Only the category is taken from an error body; its text is never repeated.
    let bodyCategory: ErrorCategory | undefined;
    try {
      const json = JSON.parse(reply.text) as unknown;
      const error = isRecord(json)
        ? isRecord(json.error)
          ? json.error
          : isRecord(json.envelope) && isRecord(json.envelope.error)
            ? json.envelope.error
            : undefined
        : undefined;
      if (error !== undefined && isCategory(error.category)) bodyCategory = error.category;
    } catch {
      bodyCategory = undefined;
    }
    if (status === 403) return new RemoteHttpError("policy", `remote service refused ${where} (HTTP 403)`, status);
    if (status === 404) {
      return new RemoteHttpError("invalid_response", `remote service has no ${where} (HTTP 404); check the organization url`, status);
    }
    if (status === 408) {
      return new RemoteHttpError("deadline", `remote service timed out on ${where} (HTTP 408)`, status, { outcomeUnknown: unknown });
    }
    if (status === 413) return new RemoteHttpError("capacity", `remote service rejected the request size (HTTP 413)`, status);
    if (status === 429) {
      return new RemoteHttpError("capacity", `remote service rate limit reached on ${where} (HTTP 429)`, status, {
        retryAfterMs: parseRetryAfter(reply.retryAfter, Date.now()),
      });
    }
    if (status >= 500) {
      return new RemoteHttpError("unavailable", `remote service unavailable on ${where} (HTTP ${status})`, status, {
        outcomeUnknown: unknown,
      });
    }
    if (status >= 400) {
      const category = bodyCategory ?? (status === 400 || status === 422 ? "invalid_input" : "invalid_response");
      return new RemoteHttpError(
        category,
        `remote service rejected ${where} (HTTP ${status}${bodyCategory === undefined ? "" : `, ${bodyCategory}`})`,
        status,
      );
    }
    return new RemoteHttpError("invalid_response", `remote service answered ${where} with HTTP ${status}`, status, {
      outcomeUnknown: unknown,
    });
  }
}

// ---------- organization selection ----------

/** A remote organization chosen by --org or the working directory, with the reason. */
export type ResolvedRemote = { readonly org: RemoteOrgConfig; readonly reason: string };

/**
 * The remote organization a call routes to, or null for a local one. Any
 * config or routing failure also returns null, so the local path reports the
 * same error it always has.
 */
export async function resolveRemoteOrg(
  loadConfig: ((configPath: string | undefined) => Promise<Config>) | undefined,
  configPath: string | undefined,
  request: RouteRequest,
): Promise<ResolvedRemote | null> {
  if (loadConfig === undefined) return null;
  try {
    const resolved = resolveOrg(await loadConfig(configPath), request);
    return isRemoteOrg(resolved.org) ? { org: resolved.org, reason: resolved.reason } : null;
  } catch {
    return null;
  }
}

// ---------- response parsing ----------

function parseBindingList(value: unknown, what: string): BindingMeta[] {
  if (!Array.isArray(value)) throw malformed(what);
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      typeof entry.sha256 !== "string" ||
      typeof entry.bytes !== "number"
    ) {
      throw malformed(what);
    }
    return { path: entry.path, sha256: entry.sha256, bytes: entry.bytes };
  });
}

/** Validate an envelope `error` and return it with control characters stripped from its message. */
function parseErrorField(value: unknown, what: string): { category: ErrorCategory; message: string } | null {
  if (value === null) return null;
  if (!isRecord(value) || !isCategory(value.category) || typeof value.message !== "string") throw malformed(what);
  return { ...value, category: value.category, message: stripControlCharacters(value.message) };
}

/**
 * A server timestamp for the local log: it must be an ISO-8601 date-time; one
 * more than REMOTE_MAX_CLOCK_SKEW_MS ahead of the local clock becomes the local time.
 */
function parseLogTimestamp(value: unknown, now: number): string {
  if (typeof value !== "string" || !ISO_TIMESTAMP.test(value)) throw malformed("log entry");
  const at = Date.parse(value);
  if (!Number.isFinite(at)) throw malformed("log entry");
  return at - now > REMOTE_MAX_CLOCK_SKEW_MS ? new Date(now).toISOString() : value;
}

function parseLogEntry(value: unknown, decisionId: string, context: RemoteResponseContext): LogEntry {
  const what = "log entry";
  if (!isRecord(value)) throw malformed(what);
  const v = value;
  const ok =
    v.decision_id === decisionId &&
    (v.role === "primary" || v.role === "shadow") &&
    isNullableString(v.org) &&
    (v.set === null || isRecord(v.set)) &&
    isNullableString(v.provider) &&
    isNullableString(v.model) &&
    (v.outcome === null || v.outcome === "proceed" || v.outcome === "escalate" || v.outcome === "unresolved") &&
    typeof v.shadow === "boolean" &&
    isRecord(v.answers) &&
    typeof v.timing_ms === "number" &&
    isNullableString(v.error_category) &&
    typeof v.outcome_unknown === "boolean" &&
    isNullableString(v.request_sha256);
  if (!ok) throw malformed(what);
  // Copy only the LogEntry fields, so the local log keeps its format. The org
  // is the configured one: a server-chosen name must never pick the local
  // state directory.
  return {
    ts: parseLogTimestamp(v.ts, context.now ?? Date.now()),
    decision_id: decisionId,
    role: v.role,
    org: context.org ?? v.org,
    set: v.set,
    provider: v.provider,
    model: v.model,
    outcome: v.outcome,
    shadow: v.shadow,
    answers: v.answers,
    timing_ms: v.timing_ms,
    error_category: v.error_category,
    outcome_unknown: v.outcome_unknown,
    request_sha256: v.request_sha256,
    bindings: parseBindingList(v.bindings, what),
  } as LogEntry;
}

/**
 * Validate `{ envelope, log_entries }` from `POST /v2/eval`. With `context.org`,
 * the envelope and every log entry carry the configured organization name.
 */
export function parseEvalResponse(json: unknown, context: RemoteResponseContext = {}): RemoteEvalResult {
  const what = "evaluation response";
  if (!isRecord(json) || !isRecord(json.envelope) || !Array.isArray(json.log_entries)) throw malformed(what);
  const envelope = json.envelope;
  if (
    envelope.schema_version !== 2 ||
    typeof envelope.decision_id !== "string" ||
    !isNullableString(envelope.org) ||
    !isNullableString(envelope.provider) ||
    !isNullableString(envelope.model) ||
    !Array.isArray(envelope.warnings) ||
    !envelope.warnings.every((w) => typeof w === "string") ||
    typeof envelope.outcome_unknown !== "boolean" ||
    !isRecord(envelope.answers)
  ) {
    throw malformed(what);
  }
  parseBindingList(envelope.bindings, what);
  const error = parseErrorField(envelope.error, what);
  const decisionId = envelope.decision_id;
  const logEntries = json.log_entries.map((entry) => parseLogEntry(entry, decisionId, context));
  if (logEntries.filter((entry) => entry.role === "primary").length !== 1) throw malformed(what);
  const checked = {
    ...envelope,
    ...(context.org === undefined ? {} : { org: context.org }),
    error,
  } as unknown as RemoteEnvelope;
  return { envelope: checked, logEntries };
}

/** Validate `{ envelope }` from `POST /v2/extract`. With `context.org`, the envelope carries the configured organization name. */
export function parseExtractResponse(json: unknown, context: RemoteResponseContext = {}): ExtractEnvelope {
  const what = "extraction response";
  if (!isRecord(json) || !isRecord(json.envelope)) throw malformed(what);
  const envelope = json.envelope;
  if (
    envelope.schema_version !== 2 ||
    envelope.kind !== "extract" ||
    typeof envelope.decision_id !== "string" ||
    (envelope.status !== "answered" && envelope.status !== "unresolved") ||
    !Array.isArray(envelope.warnings) ||
    !isRecord(envelope.answers)
  ) {
    throw malformed(what);
  }
  const error = parseErrorField(envelope.error, what);
  return {
    ...envelope,
    ...(context.org === undefined || !Object.hasOwn(envelope, "org") ? {} : { org: context.org }),
    error,
  } as unknown as ExtractEnvelope;
}

/**
 * Put the local binding records (with their file paths) back onto a remote
 * envelope. A successful envelope must echo exactly the bindings that were
 * sent; an error envelope that does not (for example `bindings: []` because
 * the service failed before reading them) keeps its own bindings, so its real
 * error category is reported instead of a binding mismatch.
 */
export function restoreRemoteBindings<T extends { readonly bindings: readonly BindingMeta[]; readonly error: unknown }, R extends BindingMeta>(
  envelope: T,
  records: readonly R[],
): Omit<T, "bindings"> & { readonly bindings: readonly (R | BindingMeta)[] } {
  if (envelope.error !== null && !bindingsMatch(envelope.bindings, records)) return envelope;
  return restoreBindingFiles(envelope, records);
}

function bindingsMatch(metas: readonly BindingMeta[], records: readonly BindingMeta[]): boolean {
  return (
    metas.length === records.length &&
    metas.every((meta, i) => {
      const record = records[i] as BindingMeta;
      return meta.path === record.path && meta.sha256 === record.sha256 && meta.bytes === record.bytes;
    })
  );
}

// ---------- dry-run routing ----------

/**
 * The (provider, model) a remote call would use, for offline dry runs:
 * explicit flags first, then the route defaults cached in the token file at
 * login, and only then the evidence-free `GET /v2/route`.
 */
export async function remoteTarget(
  client: RemoteClient,
  requested: { readonly provider?: string; readonly model?: string },
  kind: "eval" | "extract",
): Promise<{ provider: string; model: string }> {
  const { provider, model } = requested;
  if (provider !== undefined && model !== undefined) return { provider, model };
  const token = await readTokenFile(client.org.tokenFile);
  // Defaults cached for another resource (the url changed since login) are ignored.
  const cached = token !== undefined && resourceMatches(token.resource, client.org.url) ? token.route_defaults : null;
  if (kind === "eval") {
    if (cached !== null && (provider === undefined || provider === cached.default_provider)) {
      return { provider: provider ?? cached.default_provider, model: model ?? cached.default_model };
    }
  } else if (cached !== null) {
    // Extraction always targets clairic: its cached model, or the general default when that is clairic.
    const extractModel = cached.extract_model ?? (cached.default_provider === "clairic" ? cached.default_model : undefined);
    if (extractModel !== undefined) return { provider: "clairic", model: extractModel };
  }
  const route = await client.route({
    ...(provider === undefined ? (kind === "extract" ? { provider: "clairic" } : {}) : { provider }),
    ...(model === undefined ? {} : { model }),
  });
  return { provider: route.provider, model: route.model };
}

/**
 * An offline route for a remote dry run: the provider's documented limits
 * from CAPABILITIES and an adapter that refuses to evaluate.
 */
export function remoteDryRunRoute(org: string, target: { readonly provider: string; readonly model: string }, reason: string): Route {
  if (target.provider === "clairic") {
    throw new DecideError("policy", "clairic is an extraction provider; use decide extract instead of decide eval");
  }
  let limits: ProviderLimits;
  try {
    limits = capabilities(target.provider).limits as ProviderLimits;
  } catch (error) {
    throw new DecideError("policy", `--provider ${target.provider} is not a known evaluation provider`, { cause: error });
  }
  return {
    org,
    provider: {
      name: target.provider,
      limits,
      evaluate: async () => {
        throw new DecideError("internal", "a dry run never calls a provider");
      },
    },
    model: target.model,
    reason,
  };
}

// ---------- pacing ----------

/**
 * A shared start-time pacer: each call waits until at least `minIntervalMs`
 * after the previous call's start (2 req/s at 500 ms).
 */
export function pacer(
  minIntervalMs: number,
  deps: { readonly now?: () => number; readonly sleep?: (ms: number) => Promise<void> } = {},
): () => Promise<void> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let next = Number.NEGATIVE_INFINITY;
  return async () => {
    const current = now();
    const at = Math.max(current, next);
    next = at + minIntervalMs;
    if (at > current) await sleep(at - current);
  };
}

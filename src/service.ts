/**
 * Pure, in-memory evaluation entry points shared by the `decide` CLI and hosted
 * services. Nothing here reads files, environment variables, or the clock
 * except through `deps`, and nothing here can capture raw requests: inputs
 * carry set TOML as text and bindings as metadata only.
 */
import type { BindingMeta } from "./bind.ts";
import { CONTRACT_VERSION, parseNativeRequest } from "./contract.ts";
import { answeredEnvelope, unresolvedEnvelope, type Envelope, type EnvelopeContext } from "./envelope.ts";
import { DecideError, asDecideError, type ErrorCategory } from "./errors.ts";
import { evaluate } from "./execute.ts";
import { canonicalJson, logEntryFor, sha256Hex, type LogEntry } from "./log.ts";
import {
  validateExtractForClairic,
  validateExtractRequest,
  type ClairicUsage,
  type ExtractRequest,
} from "./providers/clairic.ts";
import type { ExtractRouteResolver, Route, RouteRequest, RouteResolver, ShadowRoute } from "./route-core.ts";
import {
  escalationsFor,
  parseSetToml,
  profileFor,
  ruleEvaluations,
  validateSetState,
  type QuestionSet,
  type SetSourceLabels,
} from "./sets.ts";
import type { NativeRequest } from "./types.ts";
import { validateForProvider, validateSetBody } from "./validate.ts";

export const DEFAULT_DEADLINE_MS = 10_000;
/** The largest deadline the core accepts; hosted services apply their own lower bound first. */
export const MAX_DEADLINE_MS = 600_000;

export type { BindingMeta };

/** Clock, identity, and routing context. Every field is injectable so callers can be deterministic. */
export type PacketDeps = {
  /** Monotonic milliseconds, for timing. */
  readonly now: () => number;
  /** Wall-clock time, for log entries. */
  readonly clock: () => Date;
  /** A new decision ID (UUIDv7). Called exactly once per packet. */
  readonly newId: () => string;
  /** Working directory for path-based org resolution; "" (the default) disables it, so `org` is required. */
  readonly cwd?: string;
  /** `now()` at the start of the caller's request, so timing_ms includes caller-side work. */
  readonly startedAt?: number;
  /** Names for set.toml and profiles.toml in error messages (the CLI passes file paths). */
  readonly setLabels?: SetSourceLabels;
};

export type EvalPacketDeps = PacketDeps & {
  /** Route resolver: route-core's configRouter on servers, or the CLI's config-file router. */
  readonly resolve: RouteResolver;
};

export type ExtractPacketDeps = PacketDeps & {
  readonly resolveExtract: ExtractRouteResolver;
};

/**
 * One evaluation packet. Without `set_toml`, `request` is a native v2 request
 * ({schema_version: 2, state, questions}); with it, `request` is {state} and
 * the set supplies the questions. Bound file text must already be inside
 * `request.state`; `bindings_meta` only describes it.
 */
export type EvalPacketInput = {
  readonly request: unknown;
  readonly set_toml?: string;
  readonly profiles_toml?: string;
  /** Array of {path, sha256, bytes}; any other key (such as a local file path) is dropped. */
  readonly bindings_meta?: unknown;
  readonly org?: string;
  readonly provider?: string;
  readonly model?: string;
  /** Default 10000; must be an integer from 1 to 600000. */
  readonly deadline_ms?: number;
  /** Validate and route without calling a provider. */
  readonly dry_run?: boolean;
};

export type EvalPacketResult = {
  /** Internal envelope including request_sha256; render it with contract.publicEnvelope. */
  readonly envelope: Envelope;
  /** The primary entry first, then one "shadow" entry per shadow provider; all share decision_id. */
  readonly logEntries: readonly LogEntry[];
  /**
   * The normalized request, for the CLI's local --capture only. Hosted services
   * must never persist or log it: it contains raw state.
   */
  readonly request: NativeRequest | null;
};

export type ExtractPacketInput = {
  /** {schema_version: 2, state, fields, reference_date?, options?}. */
  readonly request: unknown;
  readonly org?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly deadline_ms?: number;
  readonly dry_run?: boolean;
};

/** The v2 extraction envelope printed by `decide extract`. Key order is part of the contract. */
export type ExtractEnvelope = {
  readonly schema_version: typeof CONTRACT_VERSION;
  readonly kind: "extract";
  readonly decision_id: string;
  readonly org: string | null;
  readonly provider: "clairic" | null;
  readonly model: string | null;
  readonly status: "answered" | "unresolved";
  readonly answers: Readonly<Record<string, unknown>>;
  readonly truncated: boolean;
  readonly usage: ClairicUsage | null;
  readonly warnings: readonly string[];
  readonly request_sha256: string | null;
  readonly timing_ms: number;
  readonly error: { readonly category: ErrorCategory; readonly message: string; readonly outcome_unknown: boolean } | null;
  readonly validation?: { readonly checked: readonly string[]; readonly not_checked: readonly string[] };
};

export type ExtractPacketResult = {
  readonly envelope: ExtractEnvelope;
  /** Always empty: extraction answers contain document text, so nothing is logged. */
  readonly logEntries: readonly LogEntry[];
};

// ---------- shared helpers ----------

/** Digest of the normalized evaluation request, as logged in request_sha256. */
export function requestDigest(request: NativeRequest | null): string | null {
  return request === null ? null : sha256Hex(canonicalJson({ state: request.state, questions: request.questions }));
}

/** Digest of a validated extraction request, as reported in request_sha256. */
export function extractRequestDigest(request: ExtractRequest): string {
  return sha256Hex(
    canonicalJson({
      state: request.state,
      fields: request.fields,
      ...(request.reference_date === undefined ? {} : { reference_date: request.reference_date }),
      ...(request.options === undefined ? {} : { options: request.options }),
    }),
  );
}

export function setInfo(set: QuestionSet | null): Envelope["set"] {
  return set === null ? null : { name: set.name, version: set.version, digest: set.digest };
}

/** Add a set's outcome, shadow flag, and escalations to an answered envelope. */
export function withSetOutcome(answered: Envelope, set: QuestionSet, providerName: string, model: string): Envelope {
  const profile = profileFor(set, providerName, model);
  const escalations = escalationsFor(set, answered.answers, profile);
  return {
    ...answered,
    outcome: escalations.length > 0 ? "escalate" : "proceed",
    // Uncalibrated profiles run in shadow mode.
    shadow: !profile.calibrated,
    set: setInfo(set),
    threshold_profile: { id: profile.id, calibrated: profile.calibrated },
    escalations,
    rule_evaluations: ruleEvaluations(set, answered.answers, profile),
  };
}

const BIND_SEGMENT = /^[A-Za-z0-9_-]+$/;
const RESERVED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const SHA256 = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validate binding metadata and copy only {path, sha256, bytes}, dropping any
 * other key (a client-side file path never reaches an envelope or log).
 */
export function parseBindingsMeta(value: unknown): BindingMeta[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new DecideError("invalid_input", "bindings_meta must be an array");
  return value.map((entry, i) => {
    const where = `bindings_meta[${i}]`;
    if (!isRecord(entry)) throw new DecideError("invalid_input", `${where} must be an object`);
    const { path, sha256, bytes } = entry;
    if (
      typeof path !== "string" ||
      !path.split(".").every((segment) => BIND_SEGMENT.test(segment) && !RESERVED_SEGMENTS.has(segment))
    ) {
      throw new DecideError("invalid_input", `${where}.path must be dot-separated [A-Za-z0-9_-] segments`);
    }
    if (typeof sha256 !== "string" || !SHA256.test(sha256)) {
      throw new DecideError("invalid_input", `${where}.sha256 must be 64 lowercase hex characters`);
    }
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new DecideError("invalid_input", `${where}.bytes must be a non-negative integer`);
    }
    return { path, sha256, bytes };
  });
}

/**
 * Put local binding records (with `file`) back onto an envelope whose bindings
 * are metadata only, as returned by evalPacket or a hosted service. Records
 * must match the metadata index by index; a mismatch is invalid_response.
 */
export function restoreBindingFiles<T extends { readonly bindings: readonly BindingMeta[] }, R extends BindingMeta>(
  envelope: T,
  records: readonly R[],
): Omit<T, "bindings"> & { readonly bindings: readonly R[] } {
  const metas = envelope.bindings;
  const matches =
    metas.length === records.length &&
    metas.every((meta, i) => {
      const record = records[i] as R;
      return meta.path === record.path && meta.sha256 === record.sha256 && meta.bytes === record.bytes;
    });
  if (!matches) throw new DecideError("invalid_response", "envelope bindings do not match the local bindings");
  return { ...envelope, bindings: records };
}

/** Routing fields are passed through as given; the resolver rejects unknown values as policy errors. */
function optionalText(where: string, value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new DecideError("invalid_input", `${where} must be a string`);
  return value;
}

function deadlineOf(value: unknown): number {
  if (value === undefined) return DEFAULT_DEADLINE_MS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DEADLINE_MS) {
    throw new DecideError("invalid_input", `deadline_ms must be an integer from 1 to ${MAX_DEADLINE_MS}`);
  }
  return value;
}

function routeRequestOf(input: { org?: unknown; provider?: unknown; model?: unknown }, cwd: string): RouteRequest {
  const org = optionalText("org", input.org);
  const provider = optionalText("provider", input.provider);
  const model = optionalText("model", input.model);
  return {
    cwd,
    ...(org === undefined ? {} : { org }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
  };
}

// ---------- evaluation ----------

/** Mutable context filled in as the call progresses, so failures report what was known. */
type Progress = {
  readonly decisionId: string;
  route: Route | null;
  bindings: readonly BindingMeta[];
  warnings: string[];
  request: NativeRequest | null;
  set: QuestionSet | null;
  /** Shadow evaluations still running; logged with role "shadow", never returned. */
  shadowRuns: Promise<Envelope>[];
};

function contextOf(progress: Progress, started: number, now: () => number): EnvelopeContext {
  return {
    decisionId: progress.decisionId,
    org: progress.route?.org ?? null,
    provider: progress.route?.provider.name ?? null,
    model: progress.route?.model ?? null,
    bindings: progress.bindings,
    warnings: progress.warnings,
    timingMs: Math.round(now() - started),
  };
}

/** Run one shadow provider on the same request. Its failures stay inside its own envelope. */
async function shadowRun(
  decisionId: string,
  shadow: ShadowRoute,
  org: string,
  set: QuestionSet,
  request: NativeRequest,
  bindings: readonly BindingMeta[],
  deadlineMs: number,
  now: () => number,
): Promise<Envelope> {
  const started = now();
  const context = (model: string): EnvelopeContext => ({
    decisionId,
    org,
    provider: shadow.name,
    model,
    bindings,
    warnings: [],
    timingMs: Math.round(now() - started),
  });
  try {
    const provider = await shadow.create();
    const result = await evaluate(request, provider, { model: shadow.model, deadlineMs });
    return withSetOutcome(answeredEnvelope(context(result.model), result.answers, result.usage), set, shadow.name, result.model);
  } catch (thrown) {
    return { ...unresolvedEnvelope(context(shadow.model), asDecideError(thrown)), set: setInfo(set) };
  }
}

async function judgePacket(input: EvalPacketInput, deps: EvalPacketDeps, progress: Progress, started: number): Promise<Envelope> {
  progress.bindings = parseBindingsMeta(input.bindings_meta);
  const deadlineMs = deadlineOf(input.deadline_ms);
  const routeRequest = routeRequestOf(input, deps.cwd ?? "");
  let request: NativeRequest;
  if (input.set_toml !== undefined) {
    if (typeof input.set_toml !== "string") throw new DecideError("invalid_input", "set_toml must be a string");
    if (typeof input.profiles_toml !== "string") {
      throw new DecideError("invalid_input", "profiles_toml is required with set_toml");
    }
    const set = parseSetToml(input.set_toml, input.profiles_toml, deps.setLabels);
    progress.set = set;
    request = { kind: "native", state: validateSetState(set, validateSetBody(input.request)), questions: set.questions };
  } else {
    if (input.profiles_toml !== undefined) throw new DecideError("invalid_input", "profiles_toml requires set_toml");
    request = parseNativeRequest(input.request);
  }
  progress.request = request;
  const route = await deps.resolve(routeRequest);
  progress.route = route;
  if (input.dry_run === true) {
    validateForProvider(request, route.provider.name, route.provider.limits);
    progress.warnings.push("dry_run: no provider call was made");
    return {
      ...answeredEnvelope(contextOf(progress, started, deps.now), {}, null),
      set: setInfo(progress.set),
      validation: {
        checked: ["request_schema", "set_state_if_applicable", "bindings", "configured_route", "documented_provider_bounds"],
        not_checked: ["provider_acceptance", "authentication_validity", "model_availability", "semantic_correctness", "undocumented_limits"],
      },
    };
  }
  const set = progress.set;
  if (set !== null) {
    // Shadows start alongside the primary call, so they add no latency unless slower.
    progress.shadowRuns = (route.shadows ?? []).map((shadow) =>
      shadowRun(progress.decisionId, shadow, route.org, set, request, progress.bindings, deadlineMs, deps.now),
    );
  }
  const result = await evaluate(request, route.provider, { model: route.model, deadlineMs });
  const answered = answeredEnvelope({ ...contextOf(progress, started, deps.now), model: result.model }, result.answers, result.usage);
  return set === null ? answered : withSetOutcome(answered, set, route.provider.name, result.model);
}

/**
 * Evaluate one packet: validate, apply the set, route, call the primary
 * provider and any shadows, and build the envelope and log entries. Never
 * throws for request, routing, or provider failures; they become an
 * "unresolved" envelope. Shadow runs are awaited before returning, so a
 * server can flush every log entry before it responds.
 */
export async function evalPacket(input: EvalPacketInput, deps: EvalPacketDeps): Promise<EvalPacketResult> {
  const started = deps.startedAt ?? deps.now();
  const progress: Progress = {
    decisionId: deps.newId(),
    route: null,
    bindings: [],
    warnings: [],
    request: null,
    set: null,
    shadowRuns: [],
  };
  let envelope: Envelope;
  try {
    envelope = await judgePacket(input, deps, progress, started);
  } catch (thrown) {
    const error = asDecideError(thrown);
    envelope = { ...unresolvedEnvelope(contextOf(progress, started, deps.now), error), set: setInfo(progress.set) };
  }
  const digest = requestDigest(progress.request);
  envelope = { ...envelope, request_sha256: digest };
  const loggedAt = deps.clock();
  const shadows = await Promise.all(progress.shadowRuns);
  return {
    envelope,
    logEntries: [logEntryFor(envelope, digest, loggedAt), ...shadows.map((shadow) => logEntryFor(shadow, digest, loggedAt, "shadow"))],
    request: progress.request,
  };
}

// ---------- extraction ----------

/** An unresolved extraction envelope; exported so callers report their own pre-packet failures identically. */
export function unresolvedExtractEnvelope(
  context: { readonly decisionId: string; readonly org: string | null; readonly model: string | null; readonly requestSha256: string | null; readonly timingMs: number },
  error: DecideError,
): ExtractEnvelope {
  return {
    schema_version: CONTRACT_VERSION,
    kind: "extract",
    decision_id: context.decisionId,
    org: context.org,
    provider: context.org === null ? null : "clairic",
    model: context.model,
    status: "unresolved",
    answers: {},
    truncated: false,
    usage: null,
    warnings: [],
    request_sha256: context.requestSha256,
    timing_ms: context.timingMs,
    error: { category: error.category, message: error.message, outcome_unknown: error.outcomeUnknown },
  };
}

/**
 * Run one extraction packet through Clairic. Never throws for request,
 * routing, or provider failures; they become an "unresolved" envelope.
 */
export async function extractPacket(input: ExtractPacketInput, deps: ExtractPacketDeps): Promise<ExtractPacketResult> {
  const started = deps.startedAt ?? deps.now();
  const decisionId = deps.newId();
  let org: string | null = null;
  let model: string | null = null;
  let requestSha: string | null = null;
  try {
    const deadlineMs = deadlineOf(input.deadline_ms);
    const routeRequest = routeRequestOf(input, deps.cwd ?? "");
    const request = validateExtractRequest(input.request);
    requestSha = extractRequestDigest(request);
    const route = await deps.resolveExtract(routeRequest);
    org = route.org;
    model = route.model;
    validateExtractForClairic(request);
    if (input.dry_run === true) {
      return {
        envelope: {
          schema_version: CONTRACT_VERSION,
          kind: "extract",
          decision_id: decisionId,
          org,
          provider: "clairic",
          model,
          status: "answered",
          answers: {},
          truncated: false,
          usage: null,
          warnings: ["dry_run: no provider call was made"],
          request_sha256: requestSha,
          timing_ms: Math.round(deps.now() - started),
          error: null,
          validation: {
            checked: ["extract_schema", "configured_route", "conservative_input_budget"],
            not_checked: ["provider_acceptance", "authentication_validity", "model_availability", "semantic_correctness"],
          },
        },
        logEntries: [],
      };
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new DecideError("deadline", `no answer within ${deadlineMs} ms`, { outcomeUnknown: true }));
      }, deadlineMs);
    });
    let result;
    try {
      result = await Promise.race([route.client.extract(request, { model: route.model, signal: controller.signal }), deadline]);
    } finally {
      clearTimeout(timer);
    }
    return {
      envelope: {
        schema_version: CONTRACT_VERSION,
        kind: "extract",
        decision_id: decisionId,
        org,
        provider: "clairic",
        model: result.model,
        status: "answered",
        answers: result.answers,
        truncated: result.truncated,
        usage: result.usage,
        warnings: result.warnings,
        request_sha256: requestSha,
        timing_ms: Math.round(deps.now() - started),
        error: null,
      },
      logEntries: [],
    };
  } catch (thrown) {
    const error = asDecideError(thrown);
    return {
      envelope: unresolvedExtractEnvelope(
        { decisionId, org, model, requestSha256: requestSha, timingMs: Math.round(deps.now() - started) },
        error,
      ),
      logEntries: [],
    };
  }
}

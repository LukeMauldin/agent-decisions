/**
 * Pure, in-memory evaluation entry points shared by the `decide` CLI and hosted
 * services. Nothing here reads files, environment variables, or the clock
 * except through `deps`, and nothing here can capture raw requests: inputs
 * carry set TOML as text and bindings as metadata only.
 */
import type { BindingMeta } from "./bind.ts";
import { CONTRACT_VERSION } from "./contract.ts";
import { type Envelope } from "./envelope.ts";
import { DecideError, type ErrorCategory } from "./errors.ts";
import { type LogEntry } from "./log.ts";
import { type ClairicUsage, type ExtractRequest } from "./providers/clairic.ts";
import type { ExtractRouteResolver, RouteResolver } from "./route-core.ts";
import { type QuestionSet, type SetSourceLabels } from "./sets.ts";
import type { NativeRequest } from "./types.ts";
export declare const DEFAULT_DEADLINE_MS = 10000;
/** The largest deadline the core accepts; hosted services apply their own lower bound first. */
export declare const MAX_DEADLINE_MS = 600000;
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
    readonly error: {
        readonly category: ErrorCategory;
        readonly message: string;
        readonly outcome_unknown: boolean;
    } | null;
    readonly validation?: {
        readonly checked: readonly string[];
        readonly not_checked: readonly string[];
    };
};
export type ExtractPacketResult = {
    readonly envelope: ExtractEnvelope;
    /** Always empty: extraction answers contain document text, so nothing is logged. */
    readonly logEntries: readonly LogEntry[];
};
/** Digest of the normalized evaluation request, as logged in request_sha256. */
export declare function requestDigest(request: NativeRequest | null): string | null;
/** Digest of a validated extraction request, as reported in request_sha256. */
export declare function extractRequestDigest(request: ExtractRequest): string;
export declare function setInfo(set: QuestionSet | null): Envelope["set"];
/** Add a set's outcome, shadow flag, and escalations to an answered envelope. */
export declare function withSetOutcome(answered: Envelope, set: QuestionSet, providerName: string, model: string): Envelope;
/**
 * Validate binding metadata and copy only {path, sha256, bytes}, dropping any
 * other key (a client-side file path never reaches an envelope or log).
 */
export declare function parseBindingsMeta(value: unknown): BindingMeta[];
/**
 * Put local binding records (with `file`) back onto an envelope whose bindings
 * are metadata only, as returned by evalPacket or a hosted service. Records
 * must match the metadata index by index; a mismatch is invalid_response.
 */
export declare function restoreBindingFiles<T extends {
    readonly bindings: readonly BindingMeta[];
}, R extends BindingMeta>(envelope: T, records: readonly R[]): Omit<T, "bindings"> & {
    readonly bindings: readonly R[];
};
/**
 * Evaluate one packet: validate, apply the set, route, call the primary
 * provider and any shadows, and build the envelope and log entries. Never
 * throws for request, routing, or provider failures; they become an
 * "unresolved" envelope. Shadow runs are awaited before returning, so a
 * server can flush every log entry before it responds.
 */
export declare function evalPacket(input: EvalPacketInput, deps: EvalPacketDeps): Promise<EvalPacketResult>;
/** An unresolved extraction envelope; exported so callers report their own pre-packet failures identically. */
export declare function unresolvedExtractEnvelope(context: {
    readonly decisionId: string;
    readonly org: string | null;
    readonly model: string | null;
    readonly requestSha256: string | null;
    readonly timingMs: number;
}, error: DecideError): ExtractEnvelope;
/**
 * Run one extraction packet through Clairic. Never throws for request,
 * routing, or provider failures; they become an "unresolved" envelope.
 */
export declare function extractPacket(input: ExtractPacketInput, deps: ExtractPacketDeps): Promise<ExtractPacketResult>;

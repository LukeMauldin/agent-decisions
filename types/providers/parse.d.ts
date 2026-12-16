import { DecideError } from "../errors.ts";
import type { ProviderAnswer, Usage } from "../types.ts";
/** Helpers for reading provider response bodies, which are untrusted input. */
export declare function bad(message: string): DecideError;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function asNumber(where: string, value: unknown): number;
export declare function asOptionalNumber(where: string, value: unknown): number | null;
export declare function asString(where: string, value: unknown): string;
export declare function asNumberMap(where: string, value: unknown): Record<string, number>;
/** Map provider-reported token usage; unknown fields are ignored. */
export declare function parseUsage(value: unknown): Usage | null;
/**
 * Run a parser over an untrusted provider body. With `redact`, a validation
 * failure keeps its category but loses its message, which can quote upstream
 * keys or values (hosted runtimes, `redactErrorBody`).
 */
export declare function parseUpstream<T>(redact: boolean, parse: () => T): T;
/**
 * Parse the System One answer map shared by Jev, Clef, and Gemini:
 * `{id: {type: "choice"|"score"|"noul", ...}}`. Score probabilities are keyed
 * by level index, matching the standard format.
 */
export declare function parseSystemOneAnswers(value: unknown): Record<string, ProviderAnswer>;

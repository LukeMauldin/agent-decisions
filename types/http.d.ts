import { DecideError } from "./errors.ts";
/** Upper bound on a provider response body. */
export declare const MAX_RESPONSE_BYTES: number;
export type JsonResponse = {
    readonly status: number;
    readonly body: unknown;
    /** Raw response text, kept for fixture capture. Never includes headers. */
    readonly text: string;
};
/** A rejected fetch that failed before any request byte could reach the server. */
export declare function requestNotSent(error: unknown): boolean;
/** Classify a rejected fetch. Unknown failures are treated as possibly delivered. */
export declare function classifyFetchError(error: unknown, signal: AbortSignal): DecideError;
/**
 * Map a non-2xx status to a category. With `redactBody`, the message carries
 * only the status, so an upstream error that echoes request text cannot leak
 * it into logs.
 */
export declare function classifyStatus(status: number, text: string, redactBody?: boolean): DecideError;
/**
 * POST a JSON body. No retries and no redirects. Headers are never
 * included in errors, because they carry the credential.
 */
export declare function postJson(url: string, options: {
    readonly headers: Readonly<Record<string, string>>;
    readonly body: unknown;
    readonly signal: AbortSignal;
    readonly fetchImpl?: typeof fetch;
    /** Omit upstream response-body excerpts from error messages (hosted runtimes). */
    readonly redactErrorBody?: boolean;
}): Promise<JsonResponse>;

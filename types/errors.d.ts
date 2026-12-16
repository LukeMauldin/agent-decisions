/** Error categories and their process exit codes. */
export declare const EXIT_CODES: {
    readonly invalid_input: 2;
    readonly policy: 3;
    readonly capacity: 4;
    readonly unavailable: 5;
    readonly deadline: 6;
    readonly invalid_response: 7;
    readonly internal: 9;
};
export type ErrorCategory = keyof typeof EXIT_CODES;
/**
 * A failure that prevented a judgment. A DecideError is never a judgment: the
 * envelope reports it as outcome "unresolved".
 */
export declare class DecideError extends Error {
    readonly category: ErrorCategory;
    /** The request may have reached the provider before the failure. */
    readonly outcomeUnknown: boolean;
    constructor(category: ErrorCategory, message: string, options?: {
        readonly cause?: unknown;
        readonly outcomeUnknown?: boolean;
    });
}
export declare function exitCodeFor(category: ErrorCategory): number;
/** Wrap anything thrown into a DecideError, preserving known categories. */
export declare function asDecideError(error: unknown): DecideError;

import type { NativeRequest, Questions, Request, State } from "./types.ts";
export declare function validateQuestions(value: unknown): Questions;
/** Validate a parsed request body. */
export declare function validateRequest(value: unknown): Request;
/** Validate the body of a request whose questions come from --set-file: only state is allowed. */
export declare function validateSetBody(value: unknown): State;
/** Parse request text, mapping JSON syntax errors to invalid input. */
export declare function parseRequestText(text: string): unknown;
/** Limits a provider documents. Absent fields mean "not documented". */
export type ProviderLimits = {
    readonly maxQuestions?: number;
    readonly maxChoiceOptions?: number;
    readonly maxScoreLevels?: number;
    /** Documented context window in tokens. */
    readonly contextTokens?: number;
    /** Stricter question-ID regex source if a provider narrows the shared pattern. */
    readonly questionIdPattern?: string;
    /** True when the provider rejects an empty string state. */
    readonly rejectsEmptyState?: boolean;
    /** The provider documents silently truncating long input. */
    readonly truncatesInput: boolean;
    /** Allowed deviation of a distribution's sum from 1. */
    readonly probabilityTolerance: number;
};
/** Conservative token estimate: UTF-8 bytes divided by three. */
export declare function estimateTokens(request: NativeRequest): number;
/** Share of a truncating provider's context a request may use. */
export declare const TRUNCATION_HEADROOM = 0.75;
/** Enforce only the limits the routed provider documents. */
export declare function validateForProvider(request: NativeRequest, provider: string, limits: ProviderLimits): void;

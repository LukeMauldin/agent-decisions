import type { NativeRequest, Question, Usage } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";
export declare const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export declare const GEMINI_MODELS: readonly ["gemini-decision-1", "gemini-decision-2"];
export type GeminiModel = (typeof GEMINI_MODELS)[number];
/**
 * Documented at https://aistudio.google.com/docs/decisions-api.md (verified 2026-12-15):
 * 1-1,000 questions; 2-255 choice options; 2-255 score levels; 262,144-token context;
 * question keys must match [A-Za-z0-9_-]{1,64}.
 */
export declare const GEMINI_LIMITS: ProviderLimits;
export declare function isGeminiModel(model: string): model is GeminiModel;
/** Translate one standard question to the Google Decisions API wire format. */
export declare function toGeminiQuestion(question: Question): Record<string, unknown>;
/** Google Decisions expects text or Content blocks; serialize JSON objects/arrays as text. */
export declare function toGeminiInput(state: NativeRequest["state"]): string;
/** Map Google Decisions usage (`total_input_tokens`, `total_output_tokens`) to standard Usage. */
export declare function parseGeminiUsage(value: unknown): Usage | null;
export declare class GeminiProvider implements Provider {
    readonly name = "gemini";
    readonly limits: ProviderLimits;
    private readonly key;
    private readonly url;
    private readonly fetchImpl;
    private readonly redactErrorBody;
    constructor(options: {
        readonly key: string;
        readonly url?: string;
        readonly fetchImpl?: typeof fetch;
        readonly redactErrorBody?: boolean;
    });
    evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult>;
}

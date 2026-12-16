import type { NativeRequest, ProviderAnswer, Question } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";
export declare const OPENAI_URL = "https://api.openai.com/v1/decisions";
/** OpenAI Decisions guide, verified 2026-11-07: 400 questions; 2–10 Score levels. */
export declare const OPENAI_LIMITS: ProviderLimits;
/** Translate one standard question to the Decisions wire format. */
export declare function toOpenAiQuestion(name: string, question: Question): Record<string, unknown>;
/** Standard state becomes Decisions `input` text. */
export declare function toOpenAiInput(state: NativeRequest["state"]): string;
/** Translate the Decisions answer array back to the standard answer map. */
export declare function parseOpenAiAnswers(value: unknown): Record<string, ProviderAnswer>;
export declare class OpenAiProvider implements Provider {
    readonly name = "openai";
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

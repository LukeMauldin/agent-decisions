import type { Provider } from "./providers/types.ts";
import type { Answer, NativeRequest, Usage } from "./types.ts";
export type EvaluationResult = {
    readonly answers: Record<string, Answer>;
    readonly model: string;
    readonly usage: Usage | null;
};
/**
 * Run one request against one provider under a deadline. No automatic
 * retries. A deadline expiry is reported as outcome-unknown,
 * because the provider may already have received the request.
 */
export declare function evaluate(request: NativeRequest, provider: Provider, options: {
    readonly model: string;
    readonly deadlineMs: number;
}): Promise<EvaluationResult>;

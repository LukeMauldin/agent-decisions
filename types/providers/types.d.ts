import type { ProviderLimits } from "../validate.ts";
import type { NativeRequest, ProviderAnswer, Usage } from "../types.ts";
export type ProviderCallContext = {
    readonly model: string;
    /** Aborted when the deadline expires. */
    readonly signal: AbortSignal;
};
export type ProviderResult = {
    readonly answers: Readonly<Record<string, ProviderAnswer>>;
    /** Model the provider reports having used. */
    readonly model: string;
    readonly usage: Usage | null;
};
/**
 * A provider adapter translates the standard request format to its wire
 * format and back. It throws DecideError for every failure; it never returns
 * a failure as an answer.
 */
export interface Provider {
    readonly name: string;
    readonly limits: ProviderLimits;
    evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult>;
}

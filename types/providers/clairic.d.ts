import type { JsonObject } from "../types.ts";
export declare const CLAIRIC_MODELS: readonly ["clairic", "@cf/cloudflare/clairic"];
export type ClairicModel = (typeof CLAIRIC_MODELS)[number];
/**
 * Documented at https://developers.cloudflare.com/workers-ai/models/clairic/index.md (verified 2026-12-04).
 * The vendor page contradicts itself on whether oversized text state is truncated or rejected;
 * enforce the conservative 75% pre-flight headroom budget against the 65,273-token prompt limit.
 */
export declare const CLAIRIC_LIMITS: {
    readonly contextTokens: 65536;
    readonly promptTokens: 65273;
    readonly truncatesInput: true;
};
export type ExtractRequest = {
    readonly kind: "extract";
    readonly state: string;
    readonly fields: Readonly<Record<string, JsonObject>>;
    readonly reference_date?: string;
    readonly options?: JsonObject;
};
export type ClairicUsage = {
    readonly state_tokens?: number;
    readonly image_tokens?: number;
    readonly schema_tokens?: number;
    readonly input_tokens?: number;
    readonly output_tokens?: number;
    readonly passes?: number;
};
export type ClairicResult = {
    readonly model: string;
    readonly answers: Readonly<Record<string, unknown>>;
    readonly truncated: boolean;
    readonly usage: ClairicUsage | null;
    readonly warnings: readonly string[];
};
export declare function clairicUrl(accountId: string): string;
export declare function isClairicModel(model: string): model is ClairicModel;
/** Validate a schema_version 2 extraction request for Cloudflare Clairic. */
export declare function validateExtractRequest(value: unknown): ExtractRequest;
/** Conservative token estimate for Clairic pre-flight sizing (UTF-8 bytes / 3). */
export declare function estimateExtractTokens(request: ExtractRequest): number;
/** Enforce conservative pre-flight budget before calling Clairic. */
export declare function validateExtractForClairic(request: ExtractRequest): void;
/** Verify character-offset spans reported for extracted text answers against the sent state. */
export declare function verifyClairicSpans(state: string, answers: Readonly<Record<string, unknown>>): string[];
export declare class ClairicClient {
    readonly name = "clairic";
    private readonly key;
    private readonly url;
    private readonly fetchImpl;
    private readonly redactErrorBody;
    constructor(options: {
        readonly key: string;
        readonly accountId: string;
        readonly url?: string;
        readonly fetchImpl?: typeof fetch;
        readonly redactErrorBody?: boolean;
    });
    extract(request: ExtractRequest, context: {
        readonly model: string;
        readonly signal: AbortSignal;
    }): Promise<ClairicResult>;
}

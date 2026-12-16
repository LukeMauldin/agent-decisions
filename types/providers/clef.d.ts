import type { NativeRequest } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";
export declare const CLEF_MODELS: readonly ["clef", "clef-flash", "clef-2"];
export type ClefModel = (typeof CLEF_MODELS)[number];
/** Documented at https://developers.cloudflare.com/workers-ai/models/clef-2/. */
export declare const CLEF_LIMITS: ProviderLimits;
export declare function clefUrl(accountId: string, model: ClefModel): string;
export declare function isClefModel(model: string): model is ClefModel;
export declare class ClefProvider implements Provider {
    readonly name = "clef";
    readonly limits: ProviderLimits;
    private readonly key;
    private readonly accountId;
    private readonly url;
    private readonly fetchImpl;
    private readonly redactErrorBody;
    constructor(options: {
        readonly key: string;
        readonly accountId: string;
        readonly url?: (model: ClefModel) => string;
        readonly fetchImpl?: typeof fetch;
        readonly redactErrorBody?: boolean;
    });
    evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult>;
}

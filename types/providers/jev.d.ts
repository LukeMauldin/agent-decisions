import type { NativeRequest } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";
export declare const JEV_URL = "https://api.typesafe.ai/v1/systemone";
/** Documented at https://docs.typesafe.ai/api.md and /models.md. */
export declare const JEV_LIMITS: ProviderLimits;
export declare class JevProvider implements Provider {
    readonly name = "jev";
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

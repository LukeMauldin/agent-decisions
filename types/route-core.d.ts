import { type AnyOrgConfig, type Config, type ProviderConfig, type ProviderName } from "./config.ts";
import { ClairicClient } from "./providers/clairic.ts";
import type { Provider } from "./providers/types.ts";
export type RouteRequest = {
    readonly org?: string;
    readonly provider?: string;
    readonly model?: string;
    readonly cwd: string;
};
/** The company, provider adapter, and model one call will use. */
export type Route = {
    readonly org: string;
    readonly provider: Provider;
    readonly model: string;
    /** How the company was chosen, for `decide route` and logs. */
    readonly reason: string;
    /**
     * Providers also run in shadow on question-set requests. Each
     * is created lazily so a shadow key problem never breaks the primary call.
     */
    readonly shadows?: readonly ShadowRoute[];
};
export type ShadowRoute = {
    readonly name: string;
    readonly model: string;
    readonly create: () => Promise<Provider>;
};
export type RouteResolver = (request: RouteRequest) => Promise<Route>;
/** A resolver for when no configuration is available: every call is unroutable. */
export declare const unconfiguredRouter: RouteResolver;
/** Path canonicalization for working-directory matching; the CLI passes realpath. */
export type RealPath = (path: string) => string;
/**
 * Resolve the company in order: --org, then the working directory. No silent
 * fallback. The result may be a remote organization; callers that run
 * providers locally must reject it (configRouter does).
 */
export declare function resolveOrg(config: Config, request: RouteRequest, options?: {
    readonly realpath?: RealPath;
}): {
    org: AnyOrgConfig;
    reason: string;
};
export type ProviderFactory = (config: ProviderConfig, key: string) => Provider;
/** HTTP options threaded into every provider adapter a router creates. */
export type ProviderHttpOptions = {
    readonly fetchImpl?: typeof fetch;
    /** Omit upstream response bodies from error messages (set on hosted services). */
    readonly redactErrorBody?: boolean;
};
/** The standard adapter factory, with optional HTTP options for every adapter. */
export declare function providerFactory(http?: ProviderHttpOptions): ProviderFactory;
export declare const defaultProviderFactory: ProviderFactory;
/** The message every fail-closed secret lookup uses. Never includes a key or key name. */
export declare const MISSING_PROVIDER_SECRET = "missing provider secret";
/**
 * A readKey for runtimes with no key files: always fails closed with
 * DecideError("policy", "missing provider secret"). It is the core default,
 * so a server that forgets to supply a secret never reads a filesystem path.
 */
export declare const failClosedReadKey: (_keyFile: string) => Promise<string>;
/**
 * A readKey that looks `keyFile` up in an in-memory secret map (for example
 * Secret Manager values loaded at startup). A missing, empty, or
 * whitespace-only value fails closed with DecideError("policy", "missing
 * provider secret"); a value with inner whitespace is rejected without
 * echoing it.
 */
export declare function secretReadKey(secrets: Readonly<Record<string, string | undefined>>): (keyFile: string) => Promise<string>;
/**
 * Options shared by both config routers. Defaults are filesystem-free and
 * ignore the ambient environment: `env` defaults to {}, `readKey` to
 * failClosedReadKey, and `realpath` to the identity function.
 */
export type RouterOptions = {
    /** Key overrides by DECIDE_API_KEY_<ORG>_<PROVIDER>; consulted before readKey. */
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** Resolves a provider's key_file to the key. Must throw a DecideError when no secret exists. */
    readonly readKey?: (keyFile: string) => Promise<string>;
    readonly realpath?: RealPath;
    readonly http?: ProviderHttpOptions;
};
export type ExtractRoute = {
    readonly org: string;
    readonly client: ClairicClient;
    readonly model: string;
    readonly reason: string;
};
export type ExtractRouteResolver = (request: RouteRequest) => Promise<ExtractRoute>;
/** Environment override for a key: DECIDE_API_KEY_<ORG>_<PROVIDER>. */
export declare function keyEnvName(org: string, provider: ProviderName): string;
export declare function configRouter(config: Config, options?: RouterOptions & {
    readonly factory?: ProviderFactory;
}): RouteResolver;
export type ExtractClientFactory = (config: ProviderConfig, key: string) => ClairicClient;
export declare function configExtractRouter(config: Config, options?: RouterOptions & {
    readonly factory?: ExtractClientFactory;
}): ExtractRouteResolver;

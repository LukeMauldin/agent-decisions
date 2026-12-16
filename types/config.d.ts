export declare const EVAL_PROVIDER_NAMES: readonly ["jev", "clef", "openai", "gemini"];
export type EvalProviderName = (typeof EVAL_PROVIDER_NAMES)[number];
export declare const PROVIDER_NAMES: readonly ["jev", "clef", "openai", "gemini", "clairic"];
export type ProviderName = (typeof PROVIDER_NAMES)[number];
export type ProviderConfig = {
    readonly name: ProviderName;
    readonly model: string;
    readonly keyFile: string;
    readonly accountId?: string;
    /** Required true for gemini to confirm a Paid-tier billing project. */
    readonly paidTier?: boolean;
};
/** An organization whose providers `decide` calls directly (the default). */
export type OrgConfig = {
    readonly name: string;
    /** Absent means "local"; parseConfig never sets it, so existing callers see no change. */
    readonly mode?: "local";
    readonly defaultProvider?: EvalProviderName;
    /** Providers also called on every question-set request, logged but never shown. */
    readonly shadowProviders: readonly EvalProviderName[];
    readonly providers: Readonly<Partial<Record<ProviderName, ProviderConfig>>>;
    /** Home-expanded directory prefixes. */
    readonly paths: readonly string[];
};
/**
 * An organization served by a hosted decisions service. `decide` resolves
 * files locally and sends only the packet to `url`; it holds no provider keys.
 */
export type RemoteOrgConfig = {
    readonly name: string;
    readonly mode: "remote";
    /** Service base URL without a trailing slash: https, or http on 127.0.0.1/localhost for local tests. */
    readonly url: string;
    /** Home-expanded OAuth token file (default ~/.config/agent-decisions/tokens/<org>/token.json). */
    readonly tokenFile: string;
    /** Home-expanded directory prefixes. */
    readonly paths: readonly string[];
};
export type AnyOrgConfig = OrgConfig | RemoteOrgConfig;
export type Config = {
    /** Local organizations. */
    readonly orgs: Readonly<Record<string, OrgConfig>>;
    /** Remote organizations; absent or empty when none are configured. Names never repeat across both maps. */
    readonly remoteOrgs?: Readonly<Record<string, RemoteOrgConfig>>;
};
export declare function isRemoteOrg(org: AnyOrgConfig): org is RemoteOrgConfig;
/** Default token file for a remote organization, before home expansion. */
export declare function defaultTokenFile(org: string): string;
export declare function defaultConfigPath(home?: string): string;
/** Validate a remote service URL and return it without a trailing slash. */
export declare function parseRemoteUrl(where: string, value: unknown): string;
/** Parse and validate config text. */
export declare function parseConfig(source: string): Config;
/** Every configured organization, local and remote. */
export declare function allOrgs(config: Config): readonly AnyOrgConfig[];
/** Look up an organization by name in either map. */
export declare function orgNamed(config: Config, name: string): AnyOrgConfig | undefined;

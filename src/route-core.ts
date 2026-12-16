import {
  allOrgs,
  isRemoteOrg,
  orgNamed,
  type AnyOrgConfig,
  type Config,
  type OrgConfig,
  type ProviderConfig,
  type ProviderName,
} from "./config.ts";
import { DecideError } from "./errors.ts";
import { ClairicClient, isClairicModel } from "./providers/clairic.ts";
import { ClefProvider, isClefModel } from "./providers/clef.ts";
import { GeminiProvider, isGeminiModel } from "./providers/gemini.ts";
import { JevProvider } from "./providers/jev.ts";
import { OpenAiProvider } from "./providers/openai.ts";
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
export const unconfiguredRouter: RouteResolver = async () => {
  throw new DecideError("policy", "routing is not configured; no provider is available");
};

function policy(message: string): DecideError {
  return new DecideError("policy", message);
}

/** Path canonicalization for working-directory matching; the CLI passes realpath. */
export type RealPath = (path: string) => string;

const identityPath: RealPath = (path) => path;

function canonical(path: string, realpath: RealPath): string {
  try {
    return realpath(path);
  } catch {
    // A configured path that does not exist cannot contain the working directory.
    return path;
  }
}

/** The platform path separator, without importing node:path (Windows is not a target). */
const SEP = "/";

function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(SEP) ? root : `${root}${SEP}`);
}

/** Which company, if any, owns the working directory. */
function orgForCwd(config: Config, cwd: string, realpath: RealPath): AnyOrgConfig | undefined {
  if (cwd === "") return undefined;
  const resolved = canonical(cwd, realpath);
  const matches = allOrgs(config).filter((org) => org.paths.some((root) => contains(canonical(root, realpath), resolved)));
  if (matches.length > 1) {
    throw policy(`working directory matches several companies: ${matches.map((org) => org.name).join(", ")}`);
  }
  return matches[0];
}

/**
 * Resolve the company in order: --org, then the working directory. No silent
 * fallback. The result may be a remote organization; callers that run
 * providers locally must reject it (configRouter does).
 */
export function resolveOrg(
  config: Config,
  request: RouteRequest,
  options: { readonly realpath?: RealPath } = {},
): { org: AnyOrgConfig; reason: string } {
  if (request.org !== undefined) {
    const byFlag = orgNamed(config, request.org);
    if (byFlag === undefined) throw policy(`--org "${request.org}" is not a configured company`);
    return { org: byFlag, reason: "--org" };
  }
  const byCwd = orgForCwd(config, request.cwd, options.realpath ?? identityPath);
  if (byCwd !== undefined) {
    return { org: byCwd, reason: "working directory" };
  }
  throw policy("no company matches; pass --org or run from a configured directory");
}

function selectEvalProvider(org: OrgConfig, requested: string | undefined): ProviderConfig {
  if (requested === "clairic") {
    throw policy("clairic is an extraction provider; use decide extract instead of decide eval");
  }
  const name = (requested ?? org.defaultProvider) as ProviderName | undefined;
  if (name === undefined) {
    throw policy(`no evaluation provider is configured for ${org.name}`);
  }
  const provider = Object.hasOwn(org.providers, name) ? org.providers[name] : undefined;
  if (provider === undefined) {
    const configured = Object.keys(org.providers).join(", ");
    throw policy(`--provider ${requested} is not configured for ${org.name} (configured: ${configured})`);
  }
  return provider;
}

export type ProviderFactory = (config: ProviderConfig, key: string) => Provider;

/** HTTP options threaded into every provider adapter a router creates. */
export type ProviderHttpOptions = {
  readonly fetchImpl?: typeof fetch;
  /** Omit upstream response bodies from error messages (set on hosted services). */
  readonly redactErrorBody?: boolean;
};

function httpOptions(http: ProviderHttpOptions): { fetchImpl?: typeof fetch; redactErrorBody?: boolean } {
  return {
    ...(http.fetchImpl === undefined ? {} : { fetchImpl: http.fetchImpl }),
    ...(http.redactErrorBody === true ? { redactErrorBody: true } : {}),
  };
}

/** The standard adapter factory, with optional HTTP options for every adapter. */
export function providerFactory(http: ProviderHttpOptions = {}): ProviderFactory {
  const extra = httpOptions(http);
  return (config, key) => {
    switch (config.name) {
      case "jev":
        return new JevProvider({ key, ...extra });
      case "clef":
        return new ClefProvider({ key, accountId: config.accountId ?? "", ...extra });
      case "openai":
        return new OpenAiProvider({ key, ...extra });
      case "gemini":
        return new GeminiProvider({ key, ...extra });
      case "clairic":
        throw policy("clairic is an extraction provider; use decide extract instead of decide eval");
    }
  };
}

export const defaultProviderFactory: ProviderFactory = providerFactory();

/** The message every fail-closed secret lookup uses. Never includes a key or key name. */
export const MISSING_PROVIDER_SECRET = "missing provider secret";

/**
 * A readKey for runtimes with no key files: always fails closed with
 * DecideError("policy", "missing provider secret"). It is the core default,
 * so a server that forgets to supply a secret never reads a filesystem path.
 */
export const failClosedReadKey = async (_keyFile: string): Promise<string> => {
  throw new DecideError("policy", MISSING_PROVIDER_SECRET);
};

/**
 * A readKey that looks `keyFile` up in an in-memory secret map (for example
 * Secret Manager values loaded at startup). A missing, empty, or
 * whitespace-only value fails closed with DecideError("policy", "missing
 * provider secret"); a value with inner whitespace is rejected without
 * echoing it.
 */
export function secretReadKey(secrets: Readonly<Record<string, string | undefined>>): (keyFile: string) => Promise<string> {
  return async (keyFile) => {
    const raw = Object.hasOwn(secrets, keyFile) ? secrets[keyFile] : undefined;
    const key = raw?.trim() ?? "";
    if (key === "") throw new DecideError("policy", MISSING_PROVIDER_SECRET);
    if (/\s/.test(key)) throw new DecideError("policy", "provider secret must contain exactly one token");
    return key;
  };
}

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

function localOrg(org: AnyOrgConfig): OrgConfig {
  if (isRemoteOrg(org)) {
    throw policy(`${org.name} is a remote organization (mode = "remote"); it has no local providers`);
  }
  return org;
}

export type ExtractRoute = {
  readonly org: string;
  readonly client: ClairicClient;
  readonly model: string;
  readonly reason: string;
};

export type ExtractRouteResolver = (request: RouteRequest) => Promise<ExtractRoute>;

/** Environment override for a key: DECIDE_API_KEY_<ORG>_<PROVIDER>. */
export function keyEnvName(org: string, provider: ProviderName): string {
  return `DECIDE_API_KEY_${org.toUpperCase().replace(/-/g, "_")}_${provider.toUpperCase()}`;
}

export function configRouter(
  config: Config,
  options: RouterOptions & { readonly factory?: ProviderFactory } = {},
): RouteResolver {
  const env = options.env ?? {};
  const readKey = options.readKey ?? failClosedReadKey;
  const factory = options.factory ?? providerFactory(options.http);
  const realpath = options.realpath ?? identityPath;
  return async (request) => {
    const resolved = resolveOrg(config, request, { realpath });
    const org = localOrg(resolved.org);
    const reason = resolved.reason;
    const providerConfig = selectEvalProvider(org, request.provider);
    const model = request.model ?? providerConfig.model;
    if (providerConfig.name === "clef" && !isClefModel(model)) {
      throw policy(`model "${model}" is not a Clef model`);
    }
    if (providerConfig.name === "gemini") {
      if (!isGeminiModel(model)) throw policy(`model "${model}" is not a Gemini Decisions model`);
      if (providerConfig.paidTier !== true) throw policy("gemini requires paid_tier = true in config");
    }
    const keyFor = async (config: ProviderConfig): Promise<string> => {
      const fromEnv = env[keyEnvName(org.name, config.name)];
      return fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv.trim() : readKey(config.keyFile);
    };
    const key = await keyFor(providerConfig);
    // Shadows are the configured shadow providers other than the one chosen for this call.
    const shadows: ShadowRoute[] = org.shadowProviders
      .filter((name) => name !== providerConfig.name)
      .map((name) => org.providers[name])
      .filter((config): config is ProviderConfig => config !== undefined)
      .map((config) => ({ name: config.name, model: config.model, create: async () => factory(config, await keyFor(config)) }));
    return { org: org.name, provider: factory(providerConfig, key), model, reason, shadows };
  };
}

export type ExtractClientFactory = (config: ProviderConfig, key: string) => ClairicClient;

export function configExtractRouter(
  config: Config,
  options: RouterOptions & { readonly factory?: ExtractClientFactory } = {},
): ExtractRouteResolver {
  const env = options.env ?? {};
  const readKey = options.readKey ?? failClosedReadKey;
  const extra = httpOptions(options.http ?? {});
  const factory: ExtractClientFactory =
    options.factory ??
    ((providerConfig, key) => new ClairicClient({ key, accountId: providerConfig.accountId ?? "", ...extra }));
  const realpath = options.realpath ?? identityPath;
  return async (request) => {
    const resolved = resolveOrg(config, request, { realpath });
    const org = localOrg(resolved.org);
    const reason = resolved.reason;
    if (request.provider !== undefined && request.provider !== "clairic") {
      throw policy(`extract supports only provider "clairic"; got "${request.provider}"`);
    }
    const providerConfig = org.providers.clairic;
    if (providerConfig === undefined) {
      throw policy(`clairic is not configured for ${org.name}`);
    }
    const model = request.model ?? providerConfig.model;
    if (!isClairicModel(model)) {
      throw policy(`model "${model}" is not a Clairic model`);
    }
    const fromEnv = env[keyEnvName(org.name, "clairic")];
    const key = fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv.trim() : await readKey(providerConfig.keyFile);
    return { org: org.name, client: factory(providerConfig, key), model, reason };
  };
}

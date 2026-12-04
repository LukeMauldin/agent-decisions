import { realpathSync } from "node:fs";
import { sep } from "node:path";
import { type Config, type OrgConfig, type ProviderConfig, type ProviderName } from "./config.ts";
import { DecideError } from "./errors.ts";
import { readKeyFile } from "./keys.ts";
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

function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A configured path that does not exist cannot contain the working directory.
    return path;
  }
}

function contains(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

/** Which company, if any, owns the working directory. */
function orgForCwd(config: Config, cwd: string): OrgConfig | undefined {
  const resolved = canonical(cwd);
  const matches = Object.values(config.orgs).filter((org) =>
    org.paths.some((root) => contains(canonical(root), resolved)),
  );
  if (matches.length > 1) {
    throw policy(`working directory matches several companies: ${matches.map((org) => org.name).join(", ")}`);
  }
  return matches[0];
}

/** Resolve the company in order: --org, then the working directory. No silent fallback. */
export function resolveOrg(config: Config, request: RouteRequest): { org: OrgConfig; reason: string } {
  if (request.org !== undefined) {
    const byFlag = Object.hasOwn(config.orgs, request.org) ? config.orgs[request.org] : undefined;
    if (byFlag === undefined) throw policy(`--org "${request.org}" is not a configured company`);
    return { org: byFlag, reason: "--org" };
  }
  const byCwd = orgForCwd(config, request.cwd);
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

export const defaultProviderFactory: ProviderFactory = (config, key) => {
  switch (config.name) {
    case "jev":
      return new JevProvider({ key });
    case "clef":
      return new ClefProvider({ key, accountId: config.accountId ?? "" });
    case "openai":
      return new OpenAiProvider({ key });
    case "gemini":
      return new GeminiProvider({ key });
    case "clairic":
      throw policy("clairic is an extraction provider; use decide extract instead of decide eval");
  }
};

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
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly readKey?: (path: string) => Promise<string>;
    readonly factory?: ProviderFactory;
  } = {},
): RouteResolver {
  const env = options.env ?? process.env;
  const readKey = options.readKey ?? ((path: string) => readKeyFile(path));
  const factory = options.factory ?? defaultProviderFactory;
  return async (request) => {
    const { org, reason } = resolveOrg(config, request);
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

export function configExtractRouter(
  config: Config,
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly readKey?: (path: string) => Promise<string>;
    readonly factory?: (config: ProviderConfig, key: string) => ClairicClient;
  } = {},
): ExtractRouteResolver {
  const env = options.env ?? process.env;
  const readKey = options.readKey ?? ((path: string) => readKeyFile(path));
  const factory =
    options.factory ?? ((providerConfig, key) => new ClairicClient({ key, accountId: providerConfig.accountId ?? "" }));
  return async (request) => {
    const { org, reason } = resolveOrg(config, request);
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

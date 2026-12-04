import { homedir } from "node:os";
import { DecideError } from "./errors.ts";
import { expandHome } from "./keys.ts";

export const EVAL_PROVIDER_NAMES = ["jev", "clef", "openai", "gemini"] as const;
export type EvalProviderName = (typeof EVAL_PROVIDER_NAMES)[number];

export const PROVIDER_NAMES = [...EVAL_PROVIDER_NAMES, "clairic"] as const;
export type ProviderName = (typeof PROVIDER_NAMES)[number];

export type ProviderConfig = {
  readonly name: ProviderName;
  readonly model: string;
  readonly keyFile: string;
  readonly accountId?: string;
  /** Required true for gemini to confirm a Paid-tier billing project. */
  readonly paidTier?: boolean;
};

export type OrgConfig = {
  readonly name: string;
  readonly defaultProvider?: EvalProviderName;
  /** Providers also called on every question-set request, logged but never shown. */
  readonly shadowProviders: readonly EvalProviderName[];
  readonly providers: Readonly<Partial<Record<ProviderName, ProviderConfig>>>;
  /** Home-expanded directory prefixes. */
  readonly paths: readonly string[];
};

export type Config = {
  readonly orgs: Readonly<Record<string, OrgConfig>>;
};

const ORG_NAME = /^[a-z][a-z0-9_-]*$/;

export function defaultConfigPath(home: string = homedir()): string {
  return `${home}/.config/agent-decisions/config.toml`;
}

function configError(message: string): DecideError {
  return new DecideError("policy", `config: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(where: string, value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw configError(`${where}: unknown key "${key}"`);
  }
}

function text(where: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") throw configError(`${where} must be a non-empty string`);
  return value;
}

function textList(where: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry !== "")) {
    throw configError(`${where} must be an array of strings`);
  }
  return value as string[];
}

function providerName(where: string, value: unknown): ProviderName {
  if (typeof value !== "string" || !(PROVIDER_NAMES as readonly string[]).includes(value)) {
    throw configError(`${where} must be one of ${PROVIDER_NAMES.join(", ")}`);
  }
  return value as ProviderName;
}

function evalProviderName(where: string, value: unknown): EvalProviderName {
  if (typeof value !== "string" || !(EVAL_PROVIDER_NAMES as readonly string[]).includes(value)) {
    throw configError(`${where} must be one of ${EVAL_PROVIDER_NAMES.join(", ")}`);
  }
  return value as EvalProviderName;
}

function parseProvider(where: string, name: ProviderName, raw: Record<string, unknown>): ProviderConfig {
  const allowed =
    name === "gemini"
      ? ["model", "key_file", "paid_tier"]
      : name === "clef" || name === "clairic"
        ? ["model", "key_file", "account_id"]
        : ["model", "key_file"];
  onlyKeys(where, raw, allowed);
  let paidTier: boolean | undefined;
  if (name === "gemini") {
    if (raw.paid_tier !== true) {
      throw configError(`${where}.paid_tier = true is required for gemini to confirm a Paid-tier billing project`);
    }
    paidTier = true;
  }
  const config: ProviderConfig = {
    name,
    model: text(`${where}.model`, raw.model),
    keyFile: text(`${where}.key_file`, raw.key_file),
    ...(raw.account_id === undefined ? {} : { accountId: text(`${where}.account_id`, raw.account_id) }),
    ...(paidTier === undefined ? {} : { paidTier }),
  };
  if ((name === "clef" || name === "clairic") && config.accountId === undefined) {
    throw configError(`${where}.account_id is required for ${name}`);
  }
  return config;
}

function parseOrg(name: string, raw: unknown): OrgConfig {
  const where = `orgs.${name}`;
  if (!ORG_NAME.test(name)) throw configError(`${where}: company names must match ${ORG_NAME.source}`);
  if (!isRecord(raw)) throw configError(`${where} must be a table`);
  const common = ["paths"];
  const paths = textList(`${where}.paths`, raw.paths).map((path) => expandHome(path));
  if (raw.providers === undefined) {
    // Flat form: a single provider described inline.
    onlyKeys(where, raw, [...common, "provider", "model", "key_file", "account_id", "paid_tier"]);
    const provider = providerName(`${where}.provider`, raw.provider);
    const { paths: _p, provider: _n, ...rest } = raw;
    return {
      name,
      ...(provider === "clairic" ? {} : { defaultProvider: provider }),
      shadowProviders: [],
      providers: { [provider]: parseProvider(where, provider, rest) },
      paths,
    };
  }
  onlyKeys(where, raw, [...common, "default_provider", "providers", "shadow_providers"]);
  if (!isRecord(raw.providers)) throw configError(`${where}.providers must be a table`);
  const providers: Partial<Record<ProviderName, ProviderConfig>> = {};
  for (const [key, value] of Object.entries(raw.providers)) {
    const provider = providerName(`${where}.providers key`, key);
    if (!isRecord(value)) throw configError(`${where}.providers.${key} must be a table`);
    providers[provider] = parseProvider(`${where}.providers.${key}`, provider, value);
  }
  const hasEvalProvider = EVAL_PROVIDER_NAMES.some((p) => providers[p] !== undefined);
  let defaultProvider: EvalProviderName | undefined;
  if (raw.default_provider !== undefined || hasEvalProvider) {
    defaultProvider = evalProviderName(`${where}.default_provider`, raw.default_provider);
    if (providers[defaultProvider] === undefined) {
      throw configError(`${where}.default_provider "${defaultProvider}" is not configured under providers`);
    }
  }
  const shadowProviders = textList(`${where}.shadow_providers`, raw.shadow_providers).map((p) =>
    evalProviderName(`${where}.shadow_providers`, p),
  );
  for (const shadow of shadowProviders) {
    if (providers[shadow] === undefined) throw configError(`${where}.shadow_providers: "${shadow}" is not configured under providers`);
    if (shadow === defaultProvider) throw configError(`${where}.shadow_providers must not include the default provider`);
  }
  return {
    name,
    ...(defaultProvider === undefined ? {} : { defaultProvider }),
    shadowProviders,
    providers,
    paths,
  };
}

/** Parse and validate config text. */
export function parseConfig(source: string): Config {
  let raw: unknown;
  try {
    raw = Bun.TOML.parse(source);
  } catch (error) {
    throw new DecideError("policy", "config: not valid TOML", { cause: error });
  }
  if (!isRecord(raw)) throw configError("must be a table");
  if (raw.default_org !== undefined) {
    throw configError("default_org was removed; pass --org or configure paths for each company");
  }
  onlyKeys("config", raw, ["orgs"]);
  if (!isRecord(raw.orgs) || Object.keys(raw.orgs).length === 0) throw configError("needs at least one [orgs.<name>]");
  const orgs: Record<string, OrgConfig> = {};
  for (const [name, value] of Object.entries(raw.orgs)) {
    orgs[name] = parseOrg(name, value);
  }
  return { orgs };
}

export async function loadConfig(path: string): Promise<Config> {
  let source: string;
  try {
    source = await Bun.file(path).text();
  } catch (error) {
    throw new DecideError("policy", `config: cannot read ${path}`, { cause: error });
  }
  return parseConfig(source);
}

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, type Config } from "../src/config.ts";
import { DecideError } from "../src/errors.ts";
import { FakeProvider } from "../src/providers/fake.ts";
import { configExtractRouter, configRouter, keyEnvName, resolveOrg, type RouteRequest } from "../src/route.ts";

let root: string;
let config: Config;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "decide-route-"));
  mkdirSync(join(root, "acme", "repo"), { recursive: true });
  mkdirSync(join(root, "beta", "repo"), { recursive: true });
  mkdirSync(join(root, "neutral"), { recursive: true });
  symlinkSync(join(root, "acme"), join(root, "acme-link"));
  const source = `
[orgs.acme]
provider = "jev"
model = "jev-1.13.0"
key_file = "/keys/acme"
paths = ["${join(root, "acme")}"]

[orgs.beta]
default_provider = "clef"
paths = ["${join(root, "beta")}"]

[orgs.beta.providers.clef]
model = "clef"
account_id = "0123456789abcdef0123456789abcdef"
key_file = "/keys/beta-clef"

[orgs.beta.providers.openai]
model = "gpt-6-luna"
key_file = "/keys/beta-openai"

[orgs.beta.providers.gemini]
model = "gemini-decision-1"
paid_tier = true
key_file = "/keys/beta-gemini"

[orgs.beta.providers.clairic]
model = "clairic"
account_id = "0123456789abcdef0123456789abcdef"
key_file = "/keys/beta-clairic"
`;
  config = parseConfig(source);
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function at(path: string, extra: Omit<RouteRequest, "cwd"> = {}): RouteRequest {
  return { cwd: join(root, path), ...extra };
}

function failure(fn: () => unknown): DecideError {
  try {
    fn();
  } catch (error) {
    if (error instanceof DecideError) return error;
    throw error;
  }
  throw new Error("expected a DecideError");
}

describe("resolveOrg", () => {
  test("uses --org, then the working directory", () => {
    expect(resolveOrg(config, at("neutral", { org: "acme" })).reason).toBe("--org");
    expect(resolveOrg(config, at("beta/repo")).org.name).toBe("beta");
  });

  test("lets --org override the working directory", () => {
    expect(resolveOrg(config, at("beta/repo", { org: "acme" })).org.name).toBe("acme");
  });

  test("resolves symlinked working directories", () => {
    expect(resolveOrg(config, at("acme-link/repo")).org.name).toBe("acme");
  });

  test("does not match a sibling directory sharing a prefix", () => {
    mkdirSync(join(root, "acme-other"), { recursive: true });
    expect(failure(() => resolveOrg(config, at("acme-other"))).category).toBe("policy");
  });

  test("is unresolved when neither --org nor the working directory matches", () => {
    const error = failure(() => resolveOrg(config, at("neutral")));
    expect(error.category).toBe("policy");
    expect(error.message).toContain("no company matches");
  });

  test("rejects an unknown --org", () => {
    expect(failure(() => resolveOrg(config, at("neutral", { org: "gamma" }))).category).toBe("policy");
  });
});

describe("configRouter", () => {
  const keys: Record<string, string> = {
    "/keys/acme": "acme-key",
    "/keys/beta-clef": "clef-key",
    "/keys/beta-openai": "oa-key",
    "/keys/beta-gemini": "gemini-key",
    "/keys/beta-clairic": "clairic-key",
  };
  const seen: { name: string; key: string }[] = [];
  const router = (env: Record<string, string> = {}) =>
    configRouter(config, {
      env,
      readKey: async (path) => {
        const key = keys[path];
        if (key === undefined) throw new DecideError("policy", `cannot read key file ${path}`);
        return key;
      },
      factory: (provider, key) => {
        seen.push({ name: provider.name, key });
        return new FakeProvider([], { name: provider.name });
      },
    });

  test("builds the default provider with the configured model and key", async () => {
    const route = await router()(at("beta/repo"));
    expect(route.provider.name).toBe("clef");
    expect(route.model).toBe("clef");
    expect(seen.at(-1)).toEqual({ name: "clef", key: "clef-key" });
  });

  test("restricts --provider to the organization's providers", async () => {
    expect((await router()(at("beta/repo", { provider: "openai" }))).provider.name).toBe("openai");
    await expect(router()(at("beta/repo", { provider: "jev" }))).rejects.toThrow("not configured for beta");
  });

  test("routes Clef 2 through the configured Clef provider", async () => {
    const route = await router()(at("beta/repo", { provider: "clef", model: "clef-2" }));
    expect(route.model).toBe("clef-2");
    expect(seen.at(-1)).toEqual({ name: "clef", key: "clef-key" });
  });

  test("rejects a non-Clef model for Clef", async () => {
    await expect(router()(at("beta/repo", { model: "gpt-6-luna" }))).rejects.toThrow("not a Clef model");
    expect((await router()(at("beta/repo", { model: "clef-flash" }))).model).toBe("clef-flash");
  });

  test("prefers the per-organization, per-provider key variable", async () => {
    await router({ [keyEnvName("acme", "jev")]: "from-env" })(at("acme/repo"));
    expect(seen.at(-1)).toEqual({ name: "jev", key: "from-env" });
    expect(keyEnvName("acme", "jev")).toBe("DECIDE_API_KEY_ACME_JEV");
  });

  test("routes gemini (including gemini-decision-2 override) and rejects clairic on eval", async () => {
    const g = await router()(at("beta/repo", { provider: "gemini" }));
    expect(g.provider.name).toBe("gemini");
    expect(g.model).toBe("gemini-decision-1");
    const g2 = await router()(at("beta/repo", { provider: "gemini", model: "gemini-decision-2" }));
    expect(g2.provider.name).toBe("gemini");
    expect(g2.model).toBe("gemini-decision-2");
    await expect(router()(at("beta/repo", { provider: "gemini", model: "gemini-2.5-pro" }))).rejects.toThrow(
      "not a Gemini Decisions model",
    );
    await expect(router()(at("beta/repo", { provider: "clairic" }))).rejects.toThrow("decide extract");
  });

  test("routes clairic via configExtractRouter", async () => {
    const extractRouter = configExtractRouter(config, {
      readKey: async (path) => keys[path] ?? "",
    });
    const route = await extractRouter(at("beta/repo"));
    expect(route.org).toBe("beta");
    expect(route.model).toBe("clairic");
    await expect(extractRouter(at("acme/repo"))).rejects.toThrow("clairic is not configured for acme");
  });

  test("rejects inherited property names as --org or --provider", async () => {
    await expect(router()(at("other", { org: "constructor" }))).rejects.toThrow("not a configured company");
    await expect(router()(at("acme/repo", { provider: "constructor" }))).rejects.toThrow("not configured for acme");
  });
});

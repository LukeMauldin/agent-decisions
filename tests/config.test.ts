import { describe, expect, test } from "bun:test";
import { parseConfig } from "../src/config.ts";
import { DecideError } from "../src/errors.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";

const valid = `
[orgs.acme]
provider = "jev"
model = "jev-1.13.0"
key_file = "~/keys/acme"
paths = ["~/code/acme"]

[orgs.beta]
default_provider = "clef"
paths = ["/code/beta"]

[orgs.beta.providers.clef]
model = "clef"
account_id = "${ACCOUNT}"
key_file = "/keys/beta-clef"

[orgs.beta.providers.openai]
model = "gpt-6-luna"
key_file = "/keys/beta-openai"
`;

function policyMessage(source: string): string {
  try {
    parseConfig(source);
  } catch (error) {
    if (error instanceof DecideError && error.category === "policy") return error.message;
    throw error;
  }
  throw new Error("expected a policy error");
}

describe("parseConfig", () => {
  test("reads the flat and multi-provider forms", () => {
    const config = parseConfig(valid);
    const acme = config.orgs.acme;
    expect(acme?.defaultProvider).toBe("jev");
    expect(acme?.providers.jev?.model).toBe("jev-1.13.0");
    expect(acme?.paths[0]?.endsWith("/code/acme")).toBe(true);
    expect(acme?.paths[0]?.startsWith("~")).toBe(false);
    const beta = config.orgs.beta;
    expect(beta?.defaultProvider).toBe("clef");
    expect(beta?.providers.clef?.accountId).toBe(ACCOUNT);
    expect(beta?.providers.openai?.model).toBe("gpt-6-luna");
  });

  test("rejects unknown keys and providers", () => {
    expect(policyMessage(valid.replace('model = "jev-1.13.0"', 'model = "jev-1.13.0"\nretries = 3'))).toContain(
      "unknown key",
    );
    expect(policyMessage(valid.replace('provider = "jev"', 'provider = "kev"'))).toContain("must be one of");
  });

  test("requires an account ID for Clef", () => {
    expect(policyMessage(valid.replace(`account_id = "${ACCOUNT}"\n`, ""))).toContain("account_id is required");
  });

  test("requires the default provider to be configured", () => {
    expect(policyMessage(valid.replace('default_provider = "clef"', 'default_provider = "jev"'))).toContain(
      "is not configured",
    );
  });

  test("reads gemini (requiring paid_tier = true) and clairic providers", () => {
    const withNew = `
[orgs.work]
default_provider = "gemini"
paths = ["/code/work"]

[orgs.work.providers.gemini]
model = "gemini-decision-1"
paid_tier = true
key_file = "/keys/gemini"

[orgs.work.providers.clairic]
model = "clairic"
account_id = "${ACCOUNT}"
key_file = "/keys/cf"
`;
    const cfg = parseConfig(withNew);
    expect(cfg.orgs.work?.providers.gemini?.paidTier).toBe(true);
    expect(cfg.orgs.work?.providers.clairic?.accountId).toBe(ACCOUNT);
    expect(policyMessage(withNew.replace("paid_tier = true\n", ""))).toContain("paid_tier = true is required");
    expect(policyMessage(withNew.replace("paid_tier = true", "paid_tier = false"))).toContain("paid_tier = true is required");
    expect(policyMessage(withNew.replace(`account_id = "${ACCOUNT}"\n`, ""))).toContain("account_id is required for clairic");
    expect(policyMessage(withNew.replace('default_provider = "gemini"', 'default_provider = "clairic"'))).toContain(
      "must be one of",
    );
  });

  test("rejects the removed default_org key", () => {
    expect(policyMessage(`default_org = "acme"\n${valid}`)).toContain("default_org was removed");
  });

  test("rejects the removed targets key", () => {
    expect(policyMessage(valid.replace('paths = ["/code/beta"]', 'paths = ["/code/beta"]\ntargets = []'))).toContain(
      "unknown key",
    );
  });

  test("rejects invalid TOML and empty configs", () => {
    expect(policyMessage("a = = 1")).toContain("not valid TOML");
    expect(policyMessage("")).toContain("at least one");
  });
});

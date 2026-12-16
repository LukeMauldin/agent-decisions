import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isRemoteOrg, parseConfig, type RemoteOrgConfig } from "../src/config.ts";
import { DecideError } from "../src/errors.ts";
import { configExtractRouter, configRouter, resolveOrg } from "../src/route.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";

const remote = `
[orgs.hosted]
mode = "remote"
url = "https://decisions.example.com/"
paths = ["~/code/example"]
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

describe("remote token_file paths", () => {
  test("must be absolute or ~/-relative", () => {
    for (const relative of ["tokens/token.json", "./token.json", "~token.json"]) {
      expect(policyMessage(`${remote}token_file = "${relative}"\n`)).toContain("must be an absolute path or start with ~/");
    }
    expect((parseConfig(`${remote}token_file = "/var/tokens/t.json"\n`).remoteOrgs?.hosted as RemoteOrgConfig).tokenFile).toBe(
      "/var/tokens/t.json",
    );
    expect((parseConfig(`${remote}token_file = "~/t.json"\n`).remoteOrgs?.hosted as RemoteOrgConfig).tokenFile).toBe(
      join(homedir(), "t.json"),
    );
  });
});

describe("remote organizations in config.toml", () => {
  test("parse url, default token file, and paths", () => {
    const config = parseConfig(remote);
    expect(config.orgs).toEqual({});
    const hosted = config.remoteOrgs?.hosted as RemoteOrgConfig;
    expect(hosted).toEqual({
      name: "hosted",
      mode: "remote",
      url: "https://decisions.example.com",
      tokenFile: join(homedir(), ".config/agent-decisions/tokens/hosted/token.json"),
      paths: [join(homedir(), "code/example")],
    });
    expect(isRemoteOrg(hosted)).toBe(true);
  });

  test("accept an explicit token_file and a path prefix in url", () => {
    const config = parseConfig(`
[orgs.hosted]
mode = "remote"
url = "https://decisions.example.com/base/"
token_file = "/secure/hosted-token.json"
`);
    expect(config.remoteOrgs?.hosted?.url).toBe("https://decisions.example.com/base");
    expect(config.remoteOrgs?.hosted?.tokenFile).toBe("/secure/hosted-token.json");
    expect(config.remoteOrgs?.hosted?.paths).toEqual([]);
  });

  test("allow http only on 127.0.0.1 and localhost", () => {
    expect(parseConfig(remote.replace("https://decisions.example.com/", "http://127.0.0.1:8787")).remoteOrgs?.hosted?.url).toBe(
      "http://127.0.0.1:8787",
    );
    expect(parseConfig(remote.replace("https://decisions.example.com/", "http://localhost:8787/")).remoteOrgs?.hosted?.url).toBe(
      "http://localhost:8787",
    );
    for (const url of ["http://decisions.example.com", "http://127.0.0.2", "http://localhost.example.com", "http://[::1]:80"]) {
      expect(policyMessage(remote.replace("https://decisions.example.com/", url))).toContain("must use https://");
    }
    expect(policyMessage(remote.replace("https://decisions.example.com/", "ftp://decisions.example.com"))).toContain(
      "must use https://",
    );
  });

  test("reject malformed, credentialed, query, and fragment URLs", () => {
    expect(policyMessage(remote.replace("https://decisions.example.com/", "decisions.example.com"))).toContain("absolute URL");
    expect(policyMessage(remote.replace("https://decisions.example.com/", "https://u:p@decisions.example.com"))).toContain(
      "must not contain credentials",
    );
    expect(policyMessage(remote.replace("https://decisions.example.com/", "https://decisions.example.com/?a=1"))).toContain(
      "query or fragment",
    );
    expect(policyMessage(remote.replace("https://decisions.example.com/", "https://decisions.example.com/#x"))).toContain(
      "query or fragment",
    );
    expect(policyMessage(remote.replace('url = "https://decisions.example.com/"\n', ""))).toContain("url must be a non-empty string");
  });

  test("forbid local provider settings in a remote organization", () => {
    expect(
      policyMessage(`${remote}
[orgs.hosted.providers.jev]
model = "jev-1.14.0"
key_file = "/k"
`),
    ).toContain('mode = "remote" cannot be combined with local provider settings (providers)');
    expect(policyMessage(remote.replace('mode = "remote"', 'mode = "remote"\ndefault_provider = "jev"'))).toContain(
      "(default_provider)",
    );
    expect(policyMessage(remote.replace('mode = "remote"', 'mode = "remote"\nprovider = "jev"\nkey_file = "/k"'))).toContain(
      "(provider, key_file)",
    );
    expect(policyMessage(remote.replace('mode = "remote"', 'mode = "remote"\nretries = 3'))).toContain('unknown key "retries"');
  });

  test("reject unknown modes and accept an explicit local mode", () => {
    expect(policyMessage(remote.replace('mode = "remote"', 'mode = "hybrid"'))).toContain('mode must be "local" or "remote"');
    const local = parseConfig(`
[orgs.local]
mode = "local"
provider = "jev"
model = "jev-1.14.0"
key_file = "/k"
`);
    expect(local.orgs.local?.providers.jev?.model).toBe("jev-1.14.0");
    expect(local.orgs.local?.mode).toBeUndefined();
    expect(local.remoteOrgs).toBeUndefined();
  });
});

describe("routing with remote organizations", () => {
  let root: string;
  let config: ReturnType<typeof parseConfig>;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "decide-remote-"));
    mkdirSync(join(root, "hosted", "repo"), { recursive: true });
    mkdirSync(join(root, "local", "repo"), { recursive: true });
    config = parseConfig(`
[orgs.hosted]
mode = "remote"
url = "https://decisions.example.com"
paths = ["${join(root, "hosted")}"]

[orgs.local]
default_provider = "clef"
paths = ["${join(root, "local")}"]

[orgs.local.providers.clef]
model = "clef"
account_id = "${ACCOUNT}"
key_file = "/keys/local-clef"
`);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("mixed local and remote organizations coexist", () => {
    expect(Object.keys(config.orgs)).toEqual(["local"]);
    expect(Object.keys(config.remoteOrgs ?? {})).toEqual(["hosted"]);
  });

  test("resolveOrg returns the remote organization by --org and by working directory", () => {
    const byFlag = resolveOrg(config, { cwd: "/", org: "hosted" });
    expect(byFlag.reason).toBe("--org");
    expect(isRemoteOrg(byFlag.org) && byFlag.org.url).toBe("https://decisions.example.com");
    const byCwd = resolveOrg(config, { cwd: join(root, "hosted", "repo") });
    expect(byCwd.reason).toBe("working directory");
    expect(byCwd.org.name).toBe("hosted");
    expect(resolveOrg(config, { cwd: join(root, "local", "repo") }).org.name).toBe("local");
  });

  test("local provider routers refuse a remote organization", async () => {
    const readKey = async () => "k";
    const error = await configRouter(config, { readKey })({ cwd: "/", org: "hosted" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DecideError);
    expect((error as DecideError).category).toBe("policy");
    expect((error as DecideError).message).toContain('mode = "remote"');
    const extractError = await configExtractRouter(config, { readKey })({ cwd: "/", org: "hosted" }).catch((e: unknown) => e);
    expect((extractError as DecideError).category).toBe("policy");
    const route = await configRouter(config, { readKey })({ cwd: "/", org: "local" });
    expect(route.provider.name).toBe("clef");
  });
});

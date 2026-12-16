import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { connect } from "node:net";
import { join } from "node:path";
import {
  type AuthDeps,
  discover,
  getAccessToken,
  login,
  logout,
  type RemoteOrg,
  status,
  STATIC_CLIENT_ID,
} from "../src/auth.ts";
import { DecideError } from "../src/errors.ts";
import { acquireLock, readTokenFile, type TokenFile, writeTokenFile } from "../src/token-store.ts";
import { type FakeOptions, type FakeServer, startFakeServer } from "./fixtures/auth/fake-as.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup(options: FakeOptions = {}): Promise<{ fake: FakeServer; org: RemoteOrg; dir: string }> {
  const fake = startFakeServer(options);
  const dir = await mkdtemp(join(tmpdir(), "decide-auth-"));
  cleanups.push(() => fake.stop(), () => rm(dir, { recursive: true, force: true }));
  return { fake, dir, org: { name: "fake", url: fake.origin, tokenFile: join(dir, "tokens", "fake", "token.json") } };
}

const quiet: AuthDeps = { stderr: () => undefined };

/** A browser that follows the authorization redirect to the loopback callback. */
const followingBrowser = async (url: string): Promise<void> => {
  await fetch(url);
};

/** Send raw bytes to 127.0.0.1:<port> and return the status line of the answer. */
function rawRequest(port: number, bytes: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
    let data = "";
    socket.setTimeout(2_000, () => socket.destroy(new Error("no answer")));
    socket.on("data", (chunk) => {
      data += chunk;
      if (data.includes("\r\n")) socket.end();
    });
    socket.on("close", () => resolve(data.split("\r\n")[0] ?? ""));
    socket.on("error", reject);
  });
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000);
}

function seededToken(fake: FakeServer, overrides: Partial<TokenFile> = {}): TokenFile {
  const access = overrides.access_token ?? "at-seed";
  const refresh = overrides.refresh_token ?? "rt-seed";
  fake.seedAccessToken(access);
  fake.seedRefreshToken(refresh, overrides.client_id ?? STATIC_CLIENT_ID);
  return {
    version: 1,
    access_token: access,
    refresh_token: refresh,
    expires_at: nowSec() + 3600,
    token_endpoint: `${fake.origin}/token`,
    client_id: STATIC_CLIENT_ID,
    resource: fake.origin,
    issuer: fake.origin,
    scope: "openid email mcp:tools",
    route_defaults: { default_provider: "clef", default_model: "clef-2" },
    obtained_at: nowSec(),
    ...overrides,
  };
}

async function rejection(promise: Promise<unknown>): Promise<DecideError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DecideError);
    return error as DecideError;
  }
  throw new Error("expected a rejection");
}

const AUTH_REQUIRED =
  'authentication required for org "fake": run "decide auth login --org fake" in an interactive terminal';

describe("discover", () => {
  test("reads RFC 9728 metadata and OIDC discovery", async () => {
    const { fake, org } = await setup();
    const found = await discover(org);
    expect(found).toEqual({
      resource: fake.origin,
      issuer: fake.origin,
      authorizationEndpoint: `${fake.origin}/auth`,
      tokenEndpoint: `${fake.origin}/token`,
      registrationEndpoint: `${fake.origin}/reg`,
      revocationEndpoint: `${fake.origin}/revoke`,
      scopesSupported: ["openid", "email", "offline_access", "mcp:tools"],
    });
  });

  test("falls back to RFC 8414 metadata", async () => {
    const { fake, org } = await setup({ oidcDiscovery: false });
    expect((await discover(org)).tokenEndpoint).toBe(`${fake.origin}/token`);
  });

  test("rejects an issuer mismatch", async () => {
    const { org } = await setup({ reportedIssuer: "https://as.example" });
    const error = await rejection(discover(org));
    expect(error.category).toBe("invalid_response");
    expect(error.message).toContain("does not match");
  });

  test("rejects an AS without S256", async () => {
    const { org } = await setup({ challengeMethods: ["plain"] });
    expect((await rejection(discover(org))).message).toContain("S256");
  });

  test("rejects metadata for a different resource", async () => {
    const { org } = await setup({ reportedResource: "https://other.example" });
    expect((await rejection(discover(org))).message).toContain("expected");
  });

  test("does not follow redirects", async () => {
    const { org } = await setup({ redirectPrm: true });
    expect((await rejection(discover(org))).category).toBe("unavailable");
  });

  test("rejects a plain-http non-loopback org url", async () => {
    const error = await rejection(discover({ url: "http://as.example" }));
    expect(error.category).toBe("invalid_input");
  });
});

describe("login", () => {
  test("completes PKCE login, caches route defaults, and writes a private token file", async () => {
    const { fake, org, dir } = await setup();
    const opened: string[] = [];
    const messages: string[] = [];
    const result = await login(org, {
      stderr: (text) => messages.push(text),
      openBrowser: async (url) => {
        opened.push(url);
        await followingBrowser(url);
      },
    });

    expect(result).toMatchObject({
      clientId: STATIC_CLIENT_ID,
      dynamicallyRegistered: false,
      hasRefreshToken: true,
      routeDefaults: { default_provider: "clef", default_model: "clef-2", extract_model: "@cf/cloudflare/clairic" },
    });
    expect(opened).toHaveLength(1);
    expect(messages.join("")).toContain(opened[0] ?? "missing");

    const auth = new URL(opened[0] ?? "");
    const params = auth.searchParams;
    expect(params.get("code_challenge_method")).toBe("S256");
    expect(params.get("client_id")).toBe(STATIC_CLIENT_ID);
    expect(params.get("scope")).toBe("openid email offline_access mcp:tools");
    expect(params.get("resource")).toBe(fake.origin);
    expect(params.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(Buffer.from(params.get("state") ?? "", "base64url")).toHaveLength(16);

    const exchange = fake.tokenRequests.find((r) => r.grant_type === "authorization_code" && r.code?.startsWith("code-"));
    expect(exchange).toMatchObject({ resource: fake.origin, scope: "openid email offline_access mcp:tools" });
    expect(Buffer.from(exchange?.code_verifier ?? "", "base64url")).toHaveLength(32);
    expect(fake.routeCalls).toEqual(["Bearer at-2", "Bearer at-2"]);

    const token = await readTokenFile(org.tokenFile);
    expect(token).toMatchObject({
      access_token: "at-2",
      refresh_token: "rt-3",
      client_id: STATIC_CLIENT_ID,
      resource: fake.origin,
      issuer: fake.origin,
      token_endpoint: `${fake.origin}/token`,
      revocation_endpoint: `${fake.origin}/revoke`,
      route_defaults: { default_provider: "clef", default_model: "clef-2", extract_model: "@cf/cloudflare/clairic" },
    });
    expect(Math.abs((token?.expires_at ?? 0) - (nowSec() + 3600))).toBeLessThanOrEqual(2);

    const tokenDir = join(dir, "tokens", "fake");
    expect((await stat(tokenDir)).mode & 0o777).toBe(0o700);
    expect((await stat(org.tokenFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(tokenDir)).toEqual(["token.json"]);
  });

  test("answers 400 to a callback with the wrong state and keeps waiting for the real one", async () => {
    const { org } = await setup();
    const forged: number[] = [];
    const result = await login(org, {
      ...quiet,
      openBrowser: async (url) => {
        const response = await fetch(url, { redirect: "manual" });
        const real = new URL(response.headers.get("location") ?? "");
        const wrong = new URL(real);
        wrong.searchParams.set("state", "forged");
        forged.push((await fetch(wrong)).status);
        const missing = new URL(real);
        missing.searchParams.delete("state");
        forged.push((await fetch(missing)).status);
        expect((await fetch(real)).status).toBe(200);
      },
    });
    expect(forged).toEqual([400, 400]);
    expect(result.hasRefreshToken).toBe(true);
    expect((await readTokenFile(org.tokenFile))?.access_token).toBe("at-2");
  });

  test("a wrong-state callback alone does not complete the login (it times out)", async () => {
    const { org } = await setup();
    const error = await rejection(
      login(org, {
        ...quiet,
        callbackTimeoutMs: 300,
        openBrowser: async (url) => {
          const response = await fetch(url, { redirect: "manual" });
          const callback = new URL(response.headers.get("location") ?? "");
          callback.searchParams.set("state", "forged");
          await fetch(callback);
        },
      }),
    );
    expect(error.category).toBe("deadline");
    expect(await readTokenFile(org.tokenFile)).toBeUndefined();
  });

  test("a malformed request target gets 400 and does not break the listener", async () => {
    const { org } = await setup();
    const statuses: string[] = [];
    const result = await login(org, {
      ...quiet,
      openBrowser: async (url) => {
        const response = await fetch(url, { redirect: "manual" });
        const real = new URL(response.headers.get("location") ?? "");
        statuses.push(await rawRequest(Number(real.port), "GET http://[ HTTP/1.1\r\nHost: x\r\n\r\n"));
        expect((await fetch(real)).status).toBe(200);
      },
    });
    expect(statuses[0]).toMatch(/^HTTP\/1\.1 400/);
    expect(result.hasRefreshToken).toBe(true);
  });

  test("a failed route-defaults lookup warns with the status only, never the body", async () => {
    const { org } = await setup();
    const messages: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/v2/route")) return new Response("CANARY-ROUTE-BODY", { status: 502 });
      return fetch(input, init);
    }) as typeof fetch;
    const result = await login(org, { fetch: fetchImpl, stderr: (text) => messages.push(text), openBrowser: followingBrowser });
    expect(result.routeDefaults).toBeNull();
    expect(messages.join("")).toContain("HTTP 502");
    expect(messages.join("")).not.toContain("CANARY");
  });

  test("times out when no callback arrives", async () => {
    const { org } = await setup();
    const error = await rejection(login(org, { ...quiet, callbackTimeoutMs: 100, openBrowser: () => undefined }));
    expect(error.category).toBe("deadline");
  });

  test("registers a client when the token probe rejects decide-cli", async () => {
    const { fake, org } = await setup({ rejectStaticClient: true });
    const result = await login(org, { ...quiet, openBrowser: followingBrowser });
    expect(result.dynamicallyRegistered).toBe(true);
    expect(result.clientId).toBe("dyn-1");
    expect(fake.registrations).toHaveLength(1);
    expect(fake.registrations[0]).toMatchObject({ token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"] });
    expect(fake.authRequests.map((r) => r.client_id)).toEqual(["dyn-1"]);
    expect((await readTokenFile(org.tokenFile))?.client_id).toBe("dyn-1");
  });

  test("registers a client and retries when /auth redirects with unauthorized_client", async () => {
    const { fake, org } = await setup({ staticClientCallbackError: true });
    let opens = 0;
    const result = await login(org, {
      ...quiet,
      openBrowser: async (url) => {
        opens += 1;
        await followingBrowser(url);
      },
    });
    expect(opens).toBe(2);
    expect(result.dynamicallyRegistered).toBe(true);
    expect(fake.authRequests.map((r) => r.client_id)).toEqual([STATIC_CLIENT_ID, "dyn-1"]);
  });

  test("fails clearly when decide-cli is rejected and DCR is unavailable", async () => {
    const { org } = await setup({ rejectStaticClient: true, noRegistration: true });
    const error = await rejection(login(org, { ...quiet, openBrowser: followingBrowser }));
    expect(error.category).toBe("policy");
    expect(error.message).toContain("no registration_endpoint");
  });
});

describe("status and logout", () => {
  test("status reports the token file without token values", async () => {
    const { fake, org } = await setup();
    expect(await status(org)).toEqual({ org: "fake", tokenFile: org.tokenFile, loggedIn: false });
    await writeTokenFile(org.tokenFile, seededToken(fake));
    const current = await status(org);
    expect(current).toMatchObject({ loggedIn: true, accessTokenExpired: false, hasRefreshToken: true, clientId: STATIC_CLIENT_ID });
    expect(JSON.stringify(current)).not.toContain("at-seed");
    expect(JSON.stringify(current)).not.toContain("rt-seed");
  });

  test("logout revokes the refresh token and deletes the file", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { revocation_endpoint: `${fake.origin}/revoke` }));
    expect(await logout(org)).toEqual({ org: "fake", tokenFile: org.tokenFile, removed: true, revoked: true });
    expect(fake.revocations).toEqual([{ token: "rt-seed", token_type_hint: "refresh_token", client_id: STATIC_CLIENT_ID }]);
    expect(await readTokenFile(org.tokenFile)).toBeUndefined();
    expect((await logout(org)).removed).toBe(false);
  });
});

describe("getAccessToken", () => {
  test("returns a fresh token without network calls", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake));
    expect(await getAccessToken(org)).toBe("at-seed");
    expect(fake.tokenRequests).toHaveLength(0);
  });

  test("refreshes proactively within 60 s of expiry and persists the rotation", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() + 30 }));
    expect(await getAccessToken(org)).toBe("at-1");
    expect(fake.tokenRequests).toEqual([
      {
        grant_type: "refresh_token",
        refresh_token: "rt-seed",
        client_id: STATIC_CLIENT_ID,
        resource: fake.origin,
        scope: "openid email mcp:tools",
      },
    ]);
    const stored = await readTokenFile(org.tokenFile);
    expect(stored).toMatchObject({ access_token: "at-1", refresh_token: "rt-2", route_defaults: { default_provider: "clef" } });
    expect((await stat(org.tokenFile)).mode & 0o777).toBe(0o600);
    expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
  });

  test("forces a refresh when the server rejected the current token", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake));
    expect(await getAccessToken(org, { rejectedAccessToken: "at-seed" })).toBe("at-1");
    expect(fake.refreshCalls).toBe(1);
  });

  test("skips the refresh when a sibling already rotated the rejected token", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake));
    expect(await getAccessToken(org, { rejectedAccessToken: "at-older" })).toBe("at-seed");
    expect(fake.refreshCalls).toBe(0);
  });

  test("re-reads after the lock: a rotation that lands while waiting wins", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake));
    const held = await acquireLock(`${org.tokenFile}.lock`);
    const pending = getAccessToken(org, { rejectedAccessToken: "at-seed" });
    await Bun.sleep(200);
    await writeTokenFile(org.tokenFile, seededToken(fake, { access_token: "at-sibling", refresh_token: "rt-sibling" }));
    await held.release();
    expect(await pending).toBe("at-sibling");
    expect(fake.refreshCalls).toBe(0);
  });

  test("concurrent processes refresh exactly once", async () => {
    const { fake, org } = await setup({ refreshDelayMs: 300 });
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 10 }));
    const worker = join(import.meta.dir, "fixtures", "auth", "worker.ts");
    const children = Array.from({ length: 6 }, () =>
      Bun.spawn([process.execPath, worker, org.url, org.tokenFile], { stdout: "pipe", stderr: "pipe" }),
    );
    const results = await Promise.all(
      children.map(async (child) => {
        const [out, err, code] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        return { out, err, code };
      }),
    );
    for (const result of results) {
      expect(result).toMatchObject({ code: 0, out: "at-1", err: "" });
    }
    expect(fake.refreshCalls).toBe(1);
    expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
  }, 20_000);

  test("a token issued for another resource is never sent or refreshed", async () => {
    const { fake, org } = await setup();
    for (const expires of [nowSec() + 3600, nowSec() - 10]) {
      await writeTokenFile(org.tokenFile, seededToken(fake, { resource: "https://other.example", expires_at: expires }));
      const error = await rejection(getAccessToken(org));
      expect(error.category).toBe("policy");
      expect(error.message).toBe(AUTH_REQUIRED);
      const reactive = await rejection(getAccessToken(org, { rejectedAccessToken: "at-seed" }));
      expect(reactive.message).toBe(AUTH_REQUIRED);
    }
    expect(fake.tokenRequests).toHaveLength(0);
  });

  test("the resource comparison ignores a trailing slash, as discovery does", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { resource: `${fake.origin}/` }));
    expect(await getAccessToken(org)).toBe("at-seed");
    expect(await getAccessToken({ ...org, url: `${fake.origin}/` })).toBe("at-seed");
  });

  test("missing token file is a policy error", async () => {
    const { org } = await setup();
    const error = await rejection(getAccessToken(org));
    expect(error.category).toBe("policy");
    expect(error.message).toBe(AUTH_REQUIRED);
  });

  test("invalid_grant on refresh is a policy error", async () => {
    const { fake, org } = await setup();
    // The AS never issued this refresh token, so it answers 400 invalid_grant.
    await writeTokenFile(org.tokenFile, { ...seededToken(fake, { expires_at: nowSec() - 1 }), refresh_token: "rt-unknown" });
    const error = await rejection(getAccessToken(org));
    expect(error.category).toBe("policy");
    expect(error.message).toBe(AUTH_REQUIRED);
    expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
  });

  test("HTTP 401 on refresh is a policy error", async () => {
    const { fake, org } = await setup({ refreshFailure: { status: 401, body: { error: "invalid_token" } } });
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    expect((await rejection(getAccessToken(org))).message).toBe(AUTH_REQUIRED);
  });

  test("a 5xx refresh failure is unavailable, not an auth prompt", async () => {
    const { fake, org } = await setup({ refreshFailure: { status: 503, body: { error: "temporarily_unavailable" } } });
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    expect((await rejection(getAccessToken(org))).category).toBe("unavailable");
  });
});

describe("refresh lock", () => {
  async function deadPid(): Promise<number> {
    const child = Bun.spawn(["/usr/bin/true"]);
    await child.exited;
    return child.pid;
  }

  async function writeLock(path: string, pid: number, ageMs: number): Promise<void> {
    await writeFile(path, JSON.stringify({ pid, created_at_ms: Date.now() - ageMs }), { mode: 0o600 });
  }

  test("breaks a lock held by a dead pid older than 5 s", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    await writeLock(`${org.tokenFile}.lock`, await deadPid(), 6_000);
    const started = Date.now();
    expect(await getAccessToken(org)).toBe("at-1");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
  });

  test("waits on a young lock held by a dead pid until the dead-holder threshold", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    await writeLock(`${org.tokenFile}.lock`, await deadPid(), 0);
    const started = Date.now();
    expect(await getAccessToken(org, {}, { lock: { deadHolderAgeMs: 400 } })).toBe("at-1");
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
  });

  test("breaks any lock older than 12 s, even with a live pid", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    await writeLock(`${org.tokenFile}.lock`, process.pid, 13_000);
    expect(await getAccessToken(org)).toBe("at-1");
  });

  test("gives up after the wait deadline on a live, young lock", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    await writeLock(`${org.tokenFile}.lock`, process.pid, 0);
    const error = await rejection(getAccessToken(org, {}, { lock: { waitDeadlineMs: 300 } }));
    expect(error.category).toBe("unavailable");
    expect(error.message).toContain("lock");
    expect(fake.refreshCalls).toBe(0);
    // The foreign lock is left alone.
    expect(JSON.parse(await readFile(`${org.tokenFile}.lock`, "utf8")).pid).toBe(process.pid);
  });

  test("stale dead-pid lock with 16 contending processes: exactly one refresh, every iteration", async () => {
    const worker = join(import.meta.dir, "fixtures", "auth", "worker.ts");
    for (let iteration = 0; iteration < 10; iteration += 1) {
      const { fake, org } = await setup({ refreshDelayMs: 50 });
      await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 10 }));
      await writeLock(`${org.tokenFile}.lock`, await deadPid(), 6_000);
      const children = Array.from({ length: 16 }, () =>
        Bun.spawn([process.execPath, worker, org.url, org.tokenFile], { stdout: "pipe", stderr: "pipe" }),
      );
      const results = await Promise.all(
        children.map(async (child) => {
          const [out, err, code] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          return { out, err, code };
        }),
      );
      for (const result of results) expect(result).toMatchObject({ code: 0, out: "at-1", err: "" });
      expect(fake.refreshCalls).toBe(1);
      expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
    }
  }, 60_000);

  test("a breaker lock left by a dead process is broken by age", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake, { expires_at: nowSec() - 1 }));
    await writeLock(`${org.tokenFile}.lock`, await deadPid(), 6_000);
    await writeLock(`${org.tokenFile}.lock.break`, await deadPid(), 3_000);
    const started = Date.now();
    expect(await getAccessToken(org)).toBe("at-1");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
  });

  test("release never removes a lock that is no longer ours", async () => {
    const { org } = await setup();
    const path = `${org.tokenFile}.lock`;
    const held = await acquireLock(path);
    // Another waiter broke our lock as stale and a third process took it.
    const foreign = JSON.stringify({ pid: process.pid, created_at_ms: Date.now(), nonce: "someone-else" });
    await writeFile(path, foreign, { mode: 0o600 });
    await held.release();
    expect(await readFile(path, "utf8")).toBe(foreign);
  });

  test("lock file is 0600 and carries pid and created_at_ms", async () => {
    const { fake, org } = await setup();
    await writeTokenFile(org.tokenFile, seededToken(fake));
    const held = await acquireLock(`${org.tokenFile}.lock`);
    const payload = JSON.parse(await readFile(held.path, "utf8"));
    expect(payload.pid).toBe(process.pid);
    expect(typeof payload.created_at_ms).toBe("number");
    expect((await stat(held.path)).mode & 0o777).toBe(0o600);
    await held.release();
    expect(await readdir(join(org.tokenFile, ".."))).toEqual(["token.json"]);
  });
});

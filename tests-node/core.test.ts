// Runs under Node.js (`node --test`), not Bun: proves agent-decisions/core
// needs no Bun globals, no filesystem, and no transpiler beyond type stripping.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  configExtractRouter,
  configRouter,
  evalPacket,
  extractPacket,
  parseConfig,
  parseSetToml,
  parseToml,
  publicEnvelope,
  randomUUIDv7,
  secretReadKey,
  sha256Hex,
  VERSION,
} from "../src/core.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";

const config = parseConfig(`
[orgs.acme]
default_provider = "jev"
shadow_providers = ["clef"]

[orgs.acme.providers.jev]
model = "jev-1.14.0"
key_file = "secret:jev"

[orgs.acme.providers.clef]
model = "clef"
account_id = "${ACCOUNT}"
key_file = "secret:clef"

[orgs.acme.providers.clairic]
model = "clairic"
account_id = "${ACCOUNT}"
key_file = "secret:clairic"

[orgs.remote]
mode = "remote"
url = "https://decisions.example.com"
`);

const readKey = secretReadKey({ "secret:jev": "jev-key", "secret:clef": "clef-key", "secret:clairic": "clairic-key" });

const SET_TOML = `
name = "node-check"
version = 1
description = "Node runtime check."
guards_writes = false
failure_policy = "escalate"

[[state]]
path = "text"
type = "string"

[questions.risky]
type = "noul"
instructions = """Is state.text risky?"""

[[escalate_when]]
rule = "probability_at_least"
question = "risky"
threshold = "tau_risky"
reason = "the text may be risky"
`;
const PROFILES_TOML = "[provisional]\ncalibrated = false\ntau_risky = 0.5\n";

/** A fetch stub that answers by URL, the only network seam the core uses. */
function stubFetch(): { impl: typeof fetch; urls: string[] } {
  const urls: string[] = [];
  const impl = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/clairic")) {
      return Response.json({
        success: true,
        result: {
          model: "clairic-27b",
          answers: { total: { type: "number", p_null: 0.01, guess: 12.5, confidence: 0.9, value: 12.5 } },
          truncated: false,
          usage: { passes: 1 },
        },
      });
    }
    const answers = url.includes("cloudflare")
      ? { success: true, result: { answers: { risky: { type: "noul", noul: 0.9 } } } }
      : { model: "jev-1.14.0", answers: { risky: { type: "noul", noul: 0.1 } } };
    return Response.json(answers);
  }) as typeof fetch;
  return { impl, urls };
}

function packetDeps() {
  return {
    now: () => performance.now(),
    clock: () => new Date("2026-12-16T12:00:00Z"),
    newId: () => randomUUIDv7(),
  };
}

describe("agent-decisions/core on Node.js", () => {
  test("runs without Bun", () => {
    assert.equal((globalThis as { Bun?: unknown }).Bun, undefined);
    assert.match(process.version, /^v\d+\./);
    assert.equal(VERSION, "0.5.0");
  });

  test("portable helpers work", () => {
    assert.equal(sha256Hex("abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    assert.match(randomUUIDv7(), /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.deepEqual(parseToml('a = { b = [1, "two"] }\n[[c]]\nd = true'), { a: { b: [1, "two"] }, c: [{ d: true }] });
    assert.equal(parseSetToml(SET_TOML, PROFILES_TOML).name, "node-check");
    assert.equal(config.remoteOrgs?.remote?.url, "https://decisions.example.com");
  });

  test("evalPacket evaluates a set packet with a shadow and returns both log entries", async () => {
    const fetch = stubFetch();
    const result = await evalPacket(
      {
        request: { state: { text: "hello" } },
        set_toml: SET_TOML,
        profiles_toml: PROFILES_TOML,
        bindings_meta: [{ path: "text", sha256: "b".repeat(64), bytes: 5, file: "/home/user/secret.txt" }],
        org: "acme",
        deadline_ms: 5_000,
      },
      { ...packetDeps(), resolve: configRouter(config, { readKey, http: { fetchImpl: fetch.impl, redactErrorBody: true } }) },
    );
    assert.equal(result.envelope.error, null);
    assert.equal(result.envelope.outcome, "proceed");
    assert.deepEqual(result.envelope.bindings, [{ path: "text", sha256: "b".repeat(64), bytes: 5 }]);
    assert.deepEqual(
      result.logEntries.map((entry) => [entry.role, entry.provider, entry.outcome]),
      [
        ["primary", "jev", "proceed"],
        ["shadow", "clef", "escalate"],
      ],
    );
    assert.equal(fetch.urls.length, 2);
    const rendered = publicEnvelope(result.envelope);
    assert.equal(rendered.schema_version, 2);
    assert.equal(rendered.calibration_status, "provisional");
    assert.ok(!JSON.stringify(result).includes("/home/user"));
  });

  test("evalPacket fails closed without a provider secret", async () => {
    const result = await evalPacket(
      { request: { state: { text: "hello" } }, set_toml: SET_TOML, profiles_toml: PROFILES_TOML, org: "acme" },
      { ...packetDeps(), resolve: configRouter(config) },
    );
    assert.deepEqual(result.envelope.error, { category: "policy", message: "missing provider secret" });
  });

  test("extractPacket extracts with a stubbed Clairic", async () => {
    const fetch = stubFetch();
    const result = await extractPacket(
      {
        request: { schema_version: 2, state: "Invoice total 12.50", fields: { total: { type: "number", decimals: 2 } } },
        org: "acme",
      },
      { ...packetDeps(), resolveExtract: configExtractRouter(config, { readKey, http: { fetchImpl: fetch.impl } }) },
    );
    assert.equal(result.envelope.status, "answered");
    assert.equal(result.envelope.model, "clairic-27b");
    assert.deepEqual(result.logEntries, []);
  });
});

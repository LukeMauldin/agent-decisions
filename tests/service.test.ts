import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main, type CliDeps } from "../src/cli.ts";
import {
  configExtractRouter,
  configRouter,
  evalPacket,
  extractPacket,
  failClosedReadKey,
  parseConfig,
  publicEnvelope,
  requestDigest,
  restoreBindingFiles,
  secretReadKey,
  type EvalPacketInput,
  type RouterOptions,
} from "../src/core.ts";
import { DecideError } from "../src/errors.ts";
import { JEV_URL } from "../src/providers/jev.ts";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const fixtureDir = join(import.meta.dir, "fixtures/claim-check");
const setToml = readFileSync(join(fixtureDir, "set.toml"), "utf8");
const profilesToml = readFileSync(join(fixtureDir, "profiles.toml"), "utf8");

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
`);

const native = {
  schema_version: 2,
  state: { ticket: "Refund my last invoice" },
  questions: {
    route: { type: "choice", question: "Which team owns state.ticket?", options: { billing: "Payments", other: "Else" } },
    urgent: { type: "predicate", question: "Is state.ticket urgent?" },
  },
};
const nativeAnswers = {
  route: { type: "choice", choice: "billing", probabilities: { billing: 0.9, other: 0.1 }, confidence: 0.9 },
  urgent: { type: "noul", noul: 0.2 },
};
const setAnswers = {
  agreement: { type: "choice", choice: "agrees", probabilities: { agrees: 0.95, conflicts: 0.03, insufficient_evidence: 0.02 }, confidence: 0.9 },
  overclaims: { type: "noul", noul: 0.05 },
};
const setState = {
  state: {
    request: "Summarise",
    mode: "draft",
    evidence: { source: "The outage lasted 40 minutes.", summary: "A 40-minute outage." },
  },
};
const secrets = { "secret:jev": "jev-key", "secret:clef": "clef-key", "secret:clairic": "clairic-key" };

type Reply = { status: number; body: unknown };

/** A fetch stub answering Jev, Clef, and Clairic URLs; records request URLs and auth headers. */
function stubFetch(replies: { jev?: Reply; clef?: Reply; clairic?: Reply }) {
  const seen: { url: string; authorization: string | null }[] = [];
  const impl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, authorization: new Headers(init?.headers).get("authorization") });
    const reply = url === JEV_URL ? replies.jev : url.includes("/clairic") ? replies.clairic : replies.clef;
    if (reply === undefined) return new Response("no stub", { status: 599 });
    return new Response(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), { status: reply.status });
  }) as unknown as typeof fetch;
  return { impl, seen };
}

function deps(options: RouterOptions) {
  let tick = 0;
  return {
    resolve: configRouter(config, options),
    now: () => (tick += 5),
    clock: () => new Date("2026-12-16T12:00:00Z"),
    newId: () => "019b2000-0000-7000-8000-000000000001",
  };
}

const input = (extra: Partial<EvalPacketInput> = {}): EvalPacketInput => ({ request: native, org: "acme", ...extra });

describe("evalPacket", () => {
  test("evaluates a native request in memory and returns the primary log entry", async () => {
    const fetch = stubFetch({ jev: { status: 200, body: { model: "jev-1.14.0", answers: nativeAnswers } } });
    const result = await evalPacket(input(), deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }));
    expect(result.envelope.error).toBeNull();
    expect(result.envelope.org).toBe("acme");
    expect(result.envelope.provider).toBe("jev");
    expect(result.envelope.request_sha256).toBe(requestDigest(result.request));
    expect(result.logEntries).toHaveLength(1);
    expect(result.logEntries[0]?.role).toBe("primary");
    expect(fetch.seen).toEqual([{ url: JEV_URL, authorization: "Bearer jev-key" }]);
    const rendered = publicEnvelope(result.envelope);
    expect(rendered.schema_version).toBe(2);
    expect(rendered.calibration_status).toBe("not_applicable");
  });

  test("applies set TOML text, runs shadows, and logs primary plus shadow entries", async () => {
    const fetch = stubFetch({
      jev: { status: 200, body: { answers: setAnswers } },
      clef: { status: 200, body: { success: true, result: { answers: setAnswers } } },
    });
    const result = await evalPacket(
      input({ request: setState, set_toml: setToml, profiles_toml: profilesToml }),
      deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }),
    );
    expect(result.envelope.outcome).toBe("proceed");
    expect(result.envelope.set?.name).toBe("claim-check");
    expect(result.logEntries.map((e) => [e.role, e.provider, e.decision_id])).toEqual([
      ["primary", "jev", "019b2000-0000-7000-8000-000000000001"],
      ["shadow", "clef", "019b2000-0000-7000-8000-000000000001"],
    ]);
    expect(result.logEntries[1]?.request_sha256).toBe(result.envelope.request_sha256 ?? "missing");
  });

  test("keeps only {path, sha256, bytes} from bindings_meta", async () => {
    const fetch = stubFetch({ jev: { status: 200, body: { answers: nativeAnswers } } });
    const meta = { path: "evidence.note", sha256: "a".repeat(64), bytes: 12, file: "/Users/someone/private/note.txt" };
    const result = await evalPacket(
      input({ bindings_meta: [meta] }),
      deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }),
    );
    expect(result.envelope.bindings).toEqual([{ path: "evidence.note", sha256: "a".repeat(64), bytes: 12 }]);
    expect(JSON.stringify(result)).not.toContain("/Users/someone");
    const restored = restoreBindingFiles(result.envelope, [{ path: "evidence.note", file: "note.txt", bytes: 12, sha256: "a".repeat(64) }]);
    expect(restored.bindings[0]?.file).toBe("note.txt");
    expect(() => restoreBindingFiles(result.envelope, [])).toThrow("do not match");
  });

  test.each([
    ["bindings_meta not an array", { bindings_meta: {} }, "bindings_meta must be an array"],
    ["bad binding path", { bindings_meta: [{ path: "__proto__", sha256: "a".repeat(64), bytes: 1 }] }, "path must be"],
    ["bad binding digest", { bindings_meta: [{ path: "a", sha256: "xyz", bytes: 1 }] }, "sha256 must be"],
    ["bad binding size", { bindings_meta: [{ path: "a", sha256: "a".repeat(64), bytes: -1 }] }, "bytes must be"],
    ["set without profiles", { request: setState, set_toml: setToml }, "profiles_toml is required"],
    ["profiles without set", { profiles_toml: profilesToml }, "profiles_toml requires set_toml"],
    ["deadline too large", { deadline_ms: 600_001 }, "deadline_ms must be an integer"],
    ["non-string org", { org: 7 as unknown as string }, "org must be a string"],
    ["bad set TOML", { request: setState, set_toml: "name = = 1", profiles_toml: profilesToml }, "set.toml is not valid TOML"],
  ])("reports %s as invalid input", async (_name, extra, message) => {
    const result = await evalPacket(input(extra as Partial<EvalPacketInput>), deps({ readKey: secretReadKey(secrets) }));
    expect(result.envelope.outcome).toBe("unresolved");
    expect(result.envelope.error?.category).toBe("invalid_input");
    expect(result.envelope.error?.message).toContain(message);
    expect(result.logEntries).toHaveLength(1);
  });

  test("dry runs route and validate without calling the provider", async () => {
    const fetch = stubFetch({});
    const result = await evalPacket(input({ dry_run: true }), deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }));
    expect(result.envelope.error).toBeNull();
    expect(result.envelope.warnings).toEqual(["dry_run: no provider call was made"]);
    expect(fetch.seen).toEqual([]);
  });

  test("requires an org when no working directory is supplied", async () => {
    const result = await evalPacket({ request: native }, deps({ readKey: secretReadKey(secrets) }));
    expect(result.envelope.error?.category).toBe("policy");
  });
});

describe("fail-closed provider secrets", () => {
  test("the core default readKey never reads files and fails closed", async () => {
    await expect(failClosedReadKey("/etc/passwd")).rejects.toThrow("missing provider secret");
    const result = await evalPacket(input(), deps({}));
    expect(result.envelope.error).toEqual({ category: "policy", message: "missing provider secret" });
  });

  test("secretReadKey fails closed for missing or blank secrets and never echoes values", async () => {
    const read = secretReadKey({ present: " key \n", blank: "  ", spaced: "two words" });
    expect(await read("present")).toBe("key");
    for (const name of ["absent", "blank"]) {
      const error = await read(name).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(DecideError);
      expect((error as DecideError).category).toBe("policy");
      expect((error as DecideError).message).toBe("missing provider secret");
    }
    const spaced = (await read("spaced").catch((e: unknown) => e)) as DecideError;
    expect(spaced.message).not.toContain("two words");
  });

  test("env overrides win over readKey, and a missing shadow secret affects only the shadow", async () => {
    const fetch = stubFetch({ jev: { status: 200, body: { answers: setAnswers } } });
    const result = await evalPacket(
      input({ request: setState, set_toml: setToml, profiles_toml: profilesToml }),
      deps({ env: { DECIDE_API_KEY_ACME_JEV: "env-jev-key" }, http: { fetchImpl: fetch.impl } }),
    );
    expect(result.envelope.error).toBeNull();
    expect(fetch.seen[0]?.authorization).toBe("Bearer env-jev-key");
    expect(result.logEntries[1]?.role).toBe("shadow");
    expect(result.logEntries[1]?.error_category).toBe("policy");
  });
});

describe("upstream error redaction", () => {
  const echo = { status: 500, body: "upstream failed while reading state: Refund my last invoice" };

  test("redactErrorBody omits the upstream body from the envelope and logs", async () => {
    const fetch = stubFetch({ jev: echo });
    const result = await evalPacket(
      input(),
      deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl, redactErrorBody: true } }),
    );
    expect(result.envelope.error).toEqual({ category: "unavailable", message: "provider unavailable (HTTP 500)" });
    expect(JSON.stringify(result)).not.toContain("upstream failed");
  });

  test("without redaction the CLI keeps its excerpt", async () => {
    const fetch = stubFetch({ jev: echo });
    const result = await evalPacket(input(), deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }));
    expect(result.envelope.error?.message).toContain("upstream failed while reading state");
  });

  test("redaction also hides Cloudflare failure details", async () => {
    const fetch = stubFetch({
      jev: { status: 200, body: { answers: setAnswers } },
      clef: { status: 200, body: { success: false, errors: [{ message: "echo: A 40-minute outage." }] } },
    });
    const result = await evalPacket(
      input({ request: setState, set_toml: setToml, profiles_toml: profilesToml }),
      deps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl, redactErrorBody: true } }),
    );
    expect(result.logEntries[1]?.error_category).toBe("invalid_response");
    expect(JSON.stringify(result)).not.toContain("echo:");
  });
});

describe("extractPacket", () => {
  const extractRequest = {
    schema_version: 2,
    state: "Invoice INV-99 total 12.50",
    fields: { invoice_number: { type: "text" } },
  };
  const clairicOk = {
    status: 200,
    body: {
      success: true,
      result: {
        model: "clairic-27b",
        answers: { invoice_number: { type: "text", p_null: 0.01, span: [8, 14], guess: "INV-99", confidence: 0.99, value: "INV-99" } },
        truncated: false,
        usage: { passes: 1 },
      },
    },
  };
  function extractDeps(options: RouterOptions) {
    return {
      resolveExtract: configExtractRouter(config, options),
      now: () => 0,
      clock: () => new Date("2026-12-16T12:00:00Z"),
      newId: () => "019b2000-0000-7000-8000-000000000002",
    };
  }

  test("answers, never logs, and keeps the envelope key order", async () => {
    const fetch = stubFetch({ clairic: clairicOk });
    const result = await extractPacket(
      { request: extractRequest, org: "acme" },
      extractDeps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }),
    );
    expect(result.logEntries).toEqual([]);
    expect(result.envelope.status).toBe("answered");
    expect(Object.keys(result.envelope)).toEqual([
      "schema_version", "kind", "decision_id", "org", "provider", "model", "status", "answers",
      "truncated", "usage", "warnings", "request_sha256", "timing_ms", "error",
    ]);
    expect(fetch.seen[0]?.authorization).toBe("Bearer clairic-key");
  });

  test("dry runs without calling Clairic", async () => {
    const fetch = stubFetch({});
    const result = await extractPacket(
      { request: extractRequest, org: "acme", dry_run: true },
      extractDeps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl } }),
    );
    expect(result.envelope.warnings).toEqual(["dry_run: no provider call was made"]);
    expect(fetch.seen).toEqual([]);
  });

  test("redacts upstream bodies and fails closed without a secret", async () => {
    const fetch = stubFetch({ clairic: { status: 502, body: "echo Invoice INV-99" } });
    const redacted = await extractPacket(
      { request: extractRequest, org: "acme" },
      extractDeps({ readKey: secretReadKey(secrets), http: { fetchImpl: fetch.impl, redactErrorBody: true } }),
    );
    expect(redacted.envelope.error?.message).toBe("provider unavailable (HTTP 502)");
    const closed = await extractPacket({ request: extractRequest, org: "acme" }, extractDeps({}));
    expect(closed.envelope.error).toEqual({ category: "policy", message: "missing provider secret", outcome_unknown: false });
  });
});

describe("decide eval --capture --dry-run", () => {
  test("is rejected as invalid input before anything is read or captured", async () => {
    let stdout = "";
    let stderr = "";
    const captures: unknown[] = [];
    let reads = 0;
    const cliDeps: CliDeps = {
      readStdin: async () => {
        reads += 1;
        return new TextEncoder().encode(JSON.stringify(native));
      },
      readFile: async () => {
        reads += 1;
        throw new Error("ENOENT");
      },
      write: (text) => {
        stdout += text;
      },
      writeError: (text) => {
        stderr += text;
      },
      loadRouter: async () => configRouter(config, { readKey: secretReadKey(secrets) }),
      recorder: {
        async log() {},
        async capture(_org, payload) {
          captures.push(payload);
          return "/x";
        },
        async feedback() {},
        async orgsForDecision() {
          return [];
        },
      },
      now: () => 0,
      clock: () => new Date("2026-12-16T12:00:00Z"),
      newId: () => "019b2000-0000-7000-8000-000000000003",
      cwd: "/",
    };
    expect(await main(["eval", "--org", "acme", "--capture", "--dry-run"], cliDeps)).toBe(2);
    const envelope = JSON.parse(stdout);
    expect(envelope.error.category).toBe("invalid_input");
    expect(envelope.error.message).toContain("--capture cannot be combined with --dry-run");
    expect(stderr).toContain("invalid_input");
    expect(captures).toEqual([]);
    expect(reads).toBe(0);
  });
});

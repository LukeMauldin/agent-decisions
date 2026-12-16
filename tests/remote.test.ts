import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAccessToken } from "../src/auth.ts";
import { main, type CliDeps } from "../src/cli.ts";
import { isRemoteOrg, parseConfig, type RemoteOrgConfig } from "../src/config.ts";
import { fileRecorder } from "../src/file-recorder.ts";
import type { FeedbackEntry, LogEntry, QuestionFeedbackEntry, Recorder } from "../src/log.ts";
import { FakeProvider, type FakeStep } from "../src/providers/fake.ts";
import { pacer, parseEvalResponse, RemoteClient } from "../src/remote.ts";
import type { Route, RouteResolver } from "../src/route.ts";
import type { NativeRequest } from "../src/types.ts";
import { remoteCall } from "../scripts/calibrate.ts";
import fixtures from "./fixtures/fake-steps.json";
import { SERVER_CLOCK, SERVER_DECISION_ID, startFakeRemote, type FakeRemote, type FakeRemoteOptions } from "./fixtures/remote/fake-remote.ts";

const recorded = fixtures as unknown as Record<string, FakeStep>;
function step(name: string): FakeStep {
  const found = recorded[name];
  if (found === undefined) throw new Error(`no fixture ${name}`);
  return found;
}

const root = mkdtempSync(join(tmpdir(), "decide-remote-"));
const servers: FakeRemote[] = [];
afterAll(() => {
  for (const server of servers) server.stop();
  rmSync(root, { recursive: true, force: true });
});

const request = {
  schema_version: 2,
  state: { ticket: "Refund my last invoice" },
  questions: {
    route: {
      type: "choice",
      question: "Which team owns state.ticket?",
      options: { billing: "Payments and refunds", other: "Anything else" },
    },
    urgent: { type: "predicate", question: "Is state.ticket urgent?" },
  },
};

const claimDir = join(import.meta.dir, "fixtures/claim-check");
const summary = "A 40-minute outage affected the EU region.\n";
const setFiles: Record<string, string> = {
  "claim/set.toml": readFileSync(join(claimDir, "set.toml"), "utf8"),
  "claim/profiles.toml": readFileSync(join(claimDir, "profiles.toml"), "utf8"),
  "summary.txt": summary,
};
const setRequest = {
  state: { request: "Summarise the incident report", mode: "draft", evidence: { source: "The outage lasted 40 minutes in the EU region." } },
};
const safe: FakeStep = {
  kind: "answers",
  answers: {
    agreement: { type: "choice", choice: "agrees", probabilities: { agrees: 0.95, conflicts: 0.03, insufficient_evidence: 0.02 }, confidence: null },
    overclaims: { type: "noul", probability: 0.05 },
  },
};
const conflicts: FakeStep = {
  kind: "answers",
  model: "shadow-1",
  answers: {
    agreement: { type: "choice", choice: "conflicts", probabilities: { agrees: 0.1, conflicts: 0.8, insufficient_evidence: 0.1 }, confidence: null },
    overclaims: { type: "noul", probability: 0.4 },
  },
};

type MemoryRecorder = Recorder & { logs: LogEntry[]; feedbacks: FeedbackEntry[]; questionFeedbacks: QuestionFeedbackEntry[] };

function memoryRecorder(): MemoryRecorder {
  const logs: LogEntry[] = [];
  const feedbacks: FeedbackEntry[] = [];
  const questionFeedbacks: QuestionFeedbackEntry[] = [];
  return {
    logs,
    feedbacks,
    questionFeedbacks,
    async log(entry) {
      logs.push(entry);
    },
    async capture() {
      throw new Error("remote mode must never capture");
    },
    async feedback(entry) {
      feedbacks.push(entry);
    },
    async questionFeedback(entry) {
      questionFeedbacks.push(entry);
    },
    async lookupDecision(id) {
      return logs.filter((l) => l.decision_id === id);
    },
    async orgsForDecision(id) {
      return [...new Set(logs.filter((l) => l.decision_id === id).map((l) => l.org ?? ""))];
    },
  };
}

type Harness = { readonly remote: FakeRemote; readonly tokenFile: string; readonly config: string };

const LOCAL_ORG = `
[orgs.local]
default_provider = "jev"
paths = []

[orgs.local.providers.jev]
model = "jev-1.14.0"
key_file = "/nonexistent/key"
`;

function setup(
  options: FakeRemoteOptions & {
    readonly token?: Record<string, unknown> | null;
    readonly url?: string;
  } = {},
): Harness {
  const remote = startFakeRemote(options);
  servers.push(remote);
  const dir = mkdtempSync(join(root, "h-"));
  const tokenFile = join(dir, "token.json");
  remote.accessTokens.add("at-0");
  remote.refreshTokens.add("rt-0");
  if (options.token !== null) {
    writeFileSync(
      tokenFile,
      JSON.stringify({
        version: 1,
        access_token: "at-0",
        refresh_token: "rt-0",
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        token_endpoint: `${remote.origin}/token`,
        client_id: "decide-cli",
        resource: options.url ?? remote.origin,
        issuer: remote.origin,
        route_defaults: null,
        obtained_at: 0,
        ...options.token,
      }),
      { mode: 0o600 },
    );
  }
  const config = `[orgs.acme]\nmode = "remote"\nurl = "${options.url ?? remote.origin}"\ntoken_file = "${tokenFile}"\npaths = []\n${LOCAL_ORG}`;
  return { remote, tokenFile, config };
}

type Result = { code: number; stdout: string; stderr: string; json: Record<string, unknown>; recorder: MemoryRecorder };

async function cli(
  argv: readonly string[],
  options: {
    readonly harness?: Harness;
    readonly stdin?: string;
    readonly files?: Record<string, string>;
    readonly recorder?: MemoryRecorder;
    readonly router?: RouteResolver;
    readonly fetch?: typeof fetch;
    readonly headroomMs?: number;
    readonly isInteractive?: () => boolean;
  } = {},
): Promise<Result> {
  let stdout = "";
  let stderr = "";
  const recorder = options.recorder ?? memoryRecorder();
  const encoder = new TextEncoder();
  const deps: CliDeps = {
    readStdin: async () => encoder.encode(options.stdin ?? JSON.stringify(request)),
    readFile: async (path) => {
      const text = options.files?.[path];
      if (text !== undefined) return encoder.encode(text);
      return new Uint8Array(readFileSync(path));
    },
    write: (text) => {
      stdout += text;
    },
    writeError: (text) => {
      stderr += text;
    },
    loadRouter: async () =>
      options.router ??
      (async () => {
        throw new Error("the local router must not be used for a remote organization");
      }),
    ...(options.harness === undefined ? {} : { loadConfig: async () => parseConfig((options.harness as Harness).config) }),
    remote: {
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.headroomMs === undefined ? {} : { headroomMs: options.headroomMs }),
      ...(options.isInteractive === undefined ? {} : { isInteractive: options.isInteractive }),
    },
    recorder,
    now: () => 0,
    clock: () => SERVER_CLOCK,
    newId: () => SERVER_DECISION_ID,
    cwd: "/work",
  };
  const code = await main(argv, deps);
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(stdout.split("\n")[0] ?? "") as Record<string, unknown>;
  } catch {
    json = {};
  }
  return { code, stdout, stderr, json, recorder };
}

/** A fetch that fails the test if anything touches the network. */
function noNetwork(): { fetch: typeof fetch; calls: string[] } {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    throw Object.assign(new Error("network disabled"), { code: "ECONNREFUSED" });
  }) as unknown as typeof fetch;
  return { fetch: fetchImpl, calls };
}

function evalRequests(h: Harness) {
  return h.remote.requests.filter((r) => r.path === "/v2/eval");
}

describe("remote eval (live)", () => {
  test("prints the same envelope and logs the same entries as local mode", async () => {
    const h = setup({ steps: [step("answered")] });
    const remote = await cli(["eval", "--org", "acme"], { harness: h });
    const provider = new FakeProvider([step("answered")]);
    const local = await cli(["eval", "--org", "acme"], {
      router: async () => ({ org: "acme", provider, model: "fake-1", reason: "--org" }),
    });
    expect(remote.code).toBe(0);
    expect(local.code).toBe(0);
    expect(remote.stdout).toBe(local.stdout);
    expect(remote.recorder.logs).toEqual(local.recorder.logs);
    const sent = evalRequests(h)[0]?.body as Record<string, unknown>;
    expect(Object.keys(sent)).toEqual(["request", "deadline_ms", "bindings_meta"]);
    expect(sent.deadline_ms).toBe(10_000);
  });

  test("--set-file and --bind: parity, primary and shadow log rows, and bindings[].file restored", async () => {
    const h = setup({ steps: [safe], shadowSteps: [conflicts] });
    const argv = ["eval", "--org", "acme", "--set-file", "claim/set.toml", "--bind", "evidence.summary=summary.txt"];
    const remote = await cli(argv, { harness: h, stdin: JSON.stringify(setRequest), files: setFiles });
    const route: Route = {
      org: "acme",
      provider: new FakeProvider([safe]),
      model: "fake-1",
      reason: "--org",
      shadows: [{ name: "shadow", model: "shadow-1", create: async () => new FakeProvider([conflicts], { name: "shadow" }) }],
    };
    const local = await cli(argv, { router: async () => route, stdin: JSON.stringify(setRequest), files: setFiles });
    expect(remote.code).toBe(0);
    expect(remote.stdout).toBe(local.stdout);
    expect(remote.recorder.logs.map((l) => l.role)).toEqual(["primary", "shadow"]);
    expect(remote.recorder.logs).toEqual(local.recorder.logs);
    const bindings = remote.json.bindings as { path: string; file: string }[];
    expect(bindings[0]?.file).toBe("summary.txt");
    const sent = evalRequests(h)[0];
    const body = sent?.body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["request", "set_toml", "profiles_toml", "deadline_ms", "bindings_meta"]);
    expect(body.set_toml).toBe(setFiles["claim/set.toml"]);
    expect(JSON.stringify(body.bindings_meta)).not.toContain("file");
    expect(sent?.text).not.toContain("summary.txt");
  });

  test("refuses --capture and deadlines above 90000 without touching the network (exit 2)", async () => {
    const h = setup();
    for (const argv of [
      ["eval", "--org", "acme", "--capture"],
      ["eval", "--org", "acme", "--deadline-ms", "90001"],
      ["eval", "--org", "acme", "--dry-run", "--capture"],
    ]) {
      const run = await cli(argv, { harness: h });
      expect(run.code).toBe(2);
      expect((run.json.error as { category: string }).category).toBe("invalid_input");
    }
    expect(h.remote.requests).toHaveLength(0);
  });

  test("invalid requests fail locally exactly as in local mode, before any network call", async () => {
    const h = setup();
    const bad = JSON.stringify({ schema_version: 2, state: "x", questions: {} });
    const remote = await cli(["eval", "--org", "acme"], { harness: h, stdin: bad });
    const local = await cli(["eval", "--org", "acme"], { stdin: bad, router: async () => ({ org: "acme", provider: new FakeProvider([]), model: "fake-1", reason: "--org" }) });
    expect(remote.code).toBe(2);
    expect(remote.stdout).toBe(local.stdout);
    expect(h.remote.requests).toHaveLength(0);
  });

  const envelopeExits: [string, FakeStep, number, string[]][] = [
    ["unavailable", step("server_error"), 5, []],
    ["invalid_response", step("refusal"), 7, []],
    ["internal", { kind: "error", category: "internal", message: "boom" }, 9, []],
    ["deadline", step("hang"), 6, ["--deadline-ms", "20"]],
    ["policy", { kind: "error", category: "policy", message: "missing provider secret" }, 3, []],
    ["capacity", { kind: "error", category: "capacity", message: "too big" }, 4, []],
  ];
  for (const [category, fakeStep, exit, extra] of envelopeExits) {
    test(`maps a server ${category} envelope to exit ${exit} and logs it locally`, async () => {
      const h = setup({ steps: [fakeStep] });
      const run = await cli(["eval", "--org", "acme", ...extra], { harness: h });
      expect(run.code).toBe(exit);
      expect((run.json.error as { category: string }).category).toBe(category);
      expect(run.recorder.logs).toHaveLength(1);
      expect(run.recorder.logs[0]?.error_category).toBe(category);
    });
  }

  const httpExits: [string, { status: number; body?: unknown; raw?: string }, number, string][] = [
    ["HTTP 403", { status: 403, body: {} }, 3, "policy"],
    ["HTTP 429", { status: 429, body: {} }, 4, "capacity"],
    ["HTTP 413", { status: 413, body: {} }, 4, "capacity"],
    ["HTTP 503", { status: 503, body: {} }, 5, "unavailable"],
    ["a non-JSON 200", { status: 200, raw: "<html>oops</html>" }, 7, "invalid_response"],
    ["a malformed 200", { status: 200, body: { envelope: { schema_version: 2 } } }, 7, "invalid_response"],
    ["HTTP 400 with an error category", { status: 400, body: { error: { category: "invalid_input", message: "CANARY-STATE-TEXT" } } }, 2, "invalid_input"],
  ];
  for (const [label, reply, exit, category] of httpExits) {
    test(`maps ${label} to exit ${exit} without echoing the body`, async () => {
      const h = setup();
      h.remote.replies.push(reply.raw === undefined ? { status: reply.status, body: reply.body } : { status: reply.status, raw: reply.raw });
      const run = await cli(["eval", "--org", "acme"], { harness: h });
      expect(run.code).toBe(exit);
      expect((run.json.error as { category: string }).category).toBe(category);
      expect(run.json.org).toBe("acme");
      expect(run.stdout + run.stderr).not.toContain("CANARY");
      expect(run.stdout + run.stderr).not.toContain("oops");
      expect(run.recorder.logs).toHaveLength(1);
    });
  }

  test("an HTTP 5xx after sending marks outcome_unknown", async () => {
    const h = setup();
    h.remote.replies.push({ status: 502, body: {} });
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(5);
    expect(run.json.outcome_unknown).toBe(true);
  });

  test("a service slower than deadline + headroom is a deadline failure (exit 6)", async () => {
    const h = setup({ steps: [step("answered")] });
    h.remote.replies.push({ status: 200, body: {}, delayMs: 400 });
    const run = await cli(["eval", "--org", "acme", "--deadline-ms", "10"], { harness: h, headroomMs: 40 });
    expect(run.code).toBe(6);
    expect(run.json.outcome_unknown).toBe(true);
  });

  test("an unreachable service is unavailable (exit 5)", async () => {
    const h = setup({ url: "http://127.0.0.1:9" });
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(5);
    expect((run.json.error as { category: string }).category).toBe("unavailable");
  });

  test("without a token file the call exits 3 with the login hint", async () => {
    const h = setup({ token: null });
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(3);
    expect(run.stderr).toContain('run "decide auth login --org acme"');
    expect(h.remote.requests).toHaveLength(0);
  });
});

describe("reactive 401 refresh", () => {
  test("refreshes once and retries once", async () => {
    const h = setup({ steps: [step("answered")], token: { access_token: "stale" } });
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(0);
    expect(h.remote.refreshCalls).toBe(1);
    expect(evalRequests(h).map((r) => r.authorization)).toEqual(["Bearer stale", "Bearer at-1"]);
    expect(JSON.parse(readFileSync(h.tokenFile, "utf8")).access_token).toBe("at-1");
  });

  test("a second 401 after the refresh exits 3 without another refresh", async () => {
    const h = setup();
    h.remote.rejectAll = true;
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(3);
    expect(h.remote.refreshCalls).toBe(1);
    expect(evalRequests(h)).toHaveLength(2);
  });

  test("concurrent eval-files calls share one refresh", async () => {
    const dir = mkdtempSync(join(root, "files-"));
    for (const name of ["a.md", "b.md", "c.md"]) writeFileSync(join(dir, name), `text of ${name}`);
    writeFileSync(join(dir, "template.json"), JSON.stringify({ ...request, state: {} }));
    const h = setup({ steps: [step("answered"), step("answered"), step("answered")], token: { access_token: "stale" } });
    const run = await cli(
      ["eval-files", "--org", "acme", "--request", join(dir, "template.json"), "--concurrency", "3", join(dir, "a.md"), join(dir, "b.md"), join(dir, "c.md")],
      { harness: h },
    );
    expect(run.code).toBe(0);
    expect(h.remote.refreshCalls).toBe(1);
  });

  test("a sibling-rotated token that is not fresh is refreshed anyway", async () => {
    const h = setup({ token: { access_token: "sibling", expires_at: Math.floor(Date.now() / 1000) - 10 } });
    const org = { name: "acme", url: h.remote.origin, tokenFile: h.tokenFile };
    const token = await getAccessToken(org, { rejectedAccessToken: "rejected-one" });
    expect(token).toBe("at-1");
    expect(h.remote.refreshCalls).toBe(1);
  });
});

describe("remote dry run", () => {
  test("uses cached route defaults and makes no network call", async () => {
    const h = setup({ url: "http://127.0.0.1:9", token: { route_defaults: { default_provider: "clef", default_model: "clef-2" } } });
    const net = noNetwork();
    const run = await cli(["eval", "--org", "acme", "--dry-run"], { harness: h, fetch: net.fetch });
    expect(run.code).toBe(0);
    expect(run.json.provider).toBe("clef");
    expect(run.json.model).toBe("clef-2");
    expect(run.json.org).toBe("acme");
    expect(run.json.warnings).toEqual(["dry_run: no provider call was made"]);
    expect(net.calls).toEqual([]);
  });

  test("explicit --provider and --model need neither a token nor the network", async () => {
    const h = setup({ url: "http://127.0.0.1:9", token: null });
    const net = noNetwork();
    const run = await cli(["eval", "--org", "acme", "--dry-run", "--provider", "jev", "--model", "jev-1.14.0"], { harness: h, fetch: net.fetch });
    expect(run.code).toBe(0);
    expect(run.json.provider).toBe("jev");
    expect(net.calls).toEqual([]);
  });

  test("matches the local dry-run envelope for the same provider", async () => {
    const h = setup({ token: { route_defaults: { default_provider: "clef", default_model: "clef-2" } } });
    const remote = await cli(["eval", "--org", "acme", "--dry-run", "--set-file", "claim/set.toml", "--bind", "evidence.summary=summary.txt"], {
      harness: h,
      stdin: JSON.stringify(setRequest),
      files: setFiles,
    });
    const offline = { name: "clef", limits: (await import("../src/capabilities.ts")).capabilities("clef").limits } as unknown as FakeProvider;
    const local = await cli(["eval", "--org", "acme", "--dry-run", "--set-file", "claim/set.toml", "--bind", "evidence.summary=summary.txt"], {
      router: async () => ({ org: "acme", provider: offline, model: "clef-2", reason: "--org" }),
      stdin: JSON.stringify(setRequest),
      files: setFiles,
    });
    expect(remote.code).toBe(0);
    expect(remote.stdout).toBe(local.stdout);
    expect(h.remote.requests).toHaveLength(0);
  });

  test("without cached defaults calls only the evidence-free GET /v2/route", async () => {
    const h = setup();
    const run = await cli(["eval", "--org", "acme", "--dry-run"], { harness: h });
    expect(run.code).toBe(0);
    expect(run.json.provider).toBe("clef");
    expect(h.remote.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /v2/route"]);
    expect(h.remote.requests[0]?.text).toBe("");
    expect(JSON.stringify(h.remote.requests[0]?.query)).not.toContain("ticket");
  });

  test("an invalid request fails before even the route lookup", async () => {
    const h = setup();
    const run = await cli(["eval", "--org", "acme", "--dry-run"], { harness: h, stdin: "{}" });
    expect(run.code).toBe(2);
    expect(h.remote.requests).toHaveLength(0);
  });

  test("eval-files --dry-run with cached defaults makes no network call", async () => {
    const dir = mkdtempSync(join(root, "dry-"));
    writeFileSync(join(dir, "a.md"), "alpha");
    writeFileSync(join(dir, "template.json"), JSON.stringify({ ...request, state: {} }));
    const h = setup({ url: "http://127.0.0.1:9", token: { route_defaults: { default_provider: "jev", default_model: "jev-1.14.0" } } });
    const net = noNetwork();
    const run = await cli(["eval-files", "--org", "acme", "--dry-run", "--request", join(dir, "template.json"), join(dir, "a.md")], {
      harness: h,
      fetch: net.fetch,
    });
    expect(run.code).toBe(0);
    expect(run.json.provider).toBe("jev");
    expect((run.json.counts as { answered: number }).answered).toBe(1);
    expect(net.calls).toEqual([]);
  });

  test("extract --dry-run with --model needs no network", async () => {
    const h = setup({ url: "http://127.0.0.1:9", token: null });
    const net = noNetwork();
    const extract = { schema_version: 2, state: "Invoice total: 42 EUR", fields: { total: { type: "number" } } };
    const run = await cli(["extract", "--org", "acme", "--dry-run", "--model", "clairic"], { harness: h, fetch: net.fetch, stdin: JSON.stringify(extract) });
    expect(run.code).toBe(0);
    expect(run.json.provider).toBe("clairic");
    expect(net.calls).toEqual([]);
  });
});

describe("remote eval-files, extract, route, feedback", () => {
  test("eval-files posts each file, logs per-file entries, and exits 5 when any file is unresolved", async () => {
    const dir = mkdtempSync(join(root, "ef-"));
    writeFileSync(join(dir, "a.md"), "alpha text");
    writeFileSync(join(dir, "b.md"), "beta text");
    writeFileSync(join(dir, "template.json"), JSON.stringify({ ...request, state: {} }));
    const h = setup({ steps: [step("answered"), step("server_error")] });
    const run = await cli(
      ["eval-files", "--org", "acme", "--request", join(dir, "template.json"), "--concurrency", "1", join(dir, "a.md"), join(dir, "b.md")],
      { harness: h },
    );
    expect(run.code).toBe(5);
    expect(run.json.counts).toMatchObject({ total: 2, answered: 1, unresolved: 1 });
    expect(run.json.provider).toBe("fake");
    expect(run.recorder.logs).toHaveLength(2);
    const sent = evalRequests(h).map((r) => r.body as { bindings_meta: { path: string }[] });
    expect(sent.map((b) => b.bindings_meta[0]?.path)).toEqual(["file.text", "file.text"]);
    expect(evalRequests(h).every((r) => !r.text.includes(dir))).toBe(true);
  });

  test("eval-files rejects --concurrency outside 1..16 and remote deadlines above 90000", async () => {
    const h = setup();
    expect((await cli(["eval-files", "--org", "acme", "--concurrency", "17", "x"], { harness: h })).code).toBe(2);
    expect((await cli(["eval-files", "--org", "acme", "--deadline-ms", "90001", "x"], { harness: h })).code).toBe(2);
    expect(h.remote.requests).toHaveLength(0);
  });

  test("extract posts the request and prints the extraction envelope", async () => {
    const h = setup();
    const extract = { schema_version: 2, state: "Invoice total: 42 EUR", fields: { total: { type: "number" } } };
    const run = await cli(["extract", "--org", "acme"], { harness: h, stdin: JSON.stringify(extract) });
    expect(run.code).toBe(0);
    expect(run.json.kind).toBe("extract");
    expect(run.json.answers).toEqual({ total: { value: 42 } });
    const body = h.remote.requests[0]?.body as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["request", "deadline_ms"]);
  });

  test("extract refuses more than 16 text fields and deadlines above 90000 (exit 2)", async () => {
    const h = setup();
    const fields = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`f${i}`, { type: "text" }]));
    const many = await cli(["extract", "--org", "acme"], { harness: h, stdin: JSON.stringify({ schema_version: 2, state: "x", fields }) });
    expect(many.code).toBe(2);
    expect((many.json.error as { message: string }).message).toContain("16");
    const slow = await cli(["extract", "--org", "acme", "--deadline-ms", "90001"], {
      harness: h,
      stdin: JSON.stringify({ schema_version: 2, state: "x", fields: { a: { type: "text" } } }),
    });
    expect(slow.code).toBe(2);
    expect(h.remote.requests).toHaveLength(0);
  });

  test("route prints the service's v2 route JSON", async () => {
    const h = setup();
    const run = await cli(["route", "--org", "acme", "--provider", "jev", "--model", "jev-1.14.0"], { harness: h });
    expect(run.code).toBe(0);
    expect(run.json).toEqual({ org: "acme", provider: "jev", model: "jev-1.14.0", reason: "--org" });
    expect(h.remote.requests[0]?.query).toEqual({ provider: "jev", model: "jev-1.14.0" });
  });

  test("feedback posts to the service, then appends locally", async () => {
    const h = setup({ steps: [step("answered")] });
    const recorder = memoryRecorder();
    expect((await cli(["eval", "--org", "acme"], { harness: h, recorder })).code).toBe(0);
    const run = await cli(["feedback", "--id", SERVER_DECISION_ID, "--expected", "escalate", "--note", "n"], { harness: h, recorder });
    expect(run.code).toBe(0);
    const posted = h.remote.requests.find((r) => r.path === "/v2/feedback");
    expect(posted?.body).toEqual({ decision_id: SERVER_DECISION_ID, expected: "escalate", note: "n" });
    expect(recorder.feedbacks).toHaveLength(1);
  });

  test("question feedback posts the label; a failed post appends nothing", async () => {
    const h = setup({ steps: [step("answered")] });
    const recorder = memoryRecorder();
    await cli(["eval", "--org", "acme"], { harness: h, recorder });
    const sha = recorder.logs[0]?.request_sha256 as string;
    const args = ["feedback", "--id", SERVER_DECISION_ID, "--question", "urgent", "--label", "true", "--source", "review", "--request-sha256", sha];
    h.remote.replies.push({ status: 503, body: {} });
    const failed = await cli(args, { harness: h, recorder });
    expect(failed.code).toBe(5);
    expect(recorder.questionFeedbacks).toHaveLength(0);
    const ok = await cli(args, { harness: h, recorder });
    expect(ok.code).toBe(0);
    expect(recorder.questionFeedbacks).toHaveLength(1);
    expect(h.remote.requests.filter((r) => r.path === "/v2/feedback").at(-1)?.body).toEqual({
      decision_id: SERVER_DECISION_ID,
      question: "urgent",
      label: true,
      source: "review",
      request_sha256: sha,
    });
  });
});

/** A hand-built `POST /v2/eval` answer with one primary log entry. */
function evalReply(
  options: {
    readonly org?: string;
    readonly logOrg?: unknown;
    readonly ts?: unknown;
    readonly error?: { category: string; message: string } | null;
    readonly bindings?: unknown[];
  } = {},
) {
  const error = options.error ?? null;
  const bindings = options.bindings ?? [];
  return {
    status: 200,
    body: {
      envelope: {
        schema_version: 2,
        decision_id: SERVER_DECISION_ID,
        org: options.org ?? "acme",
        provider: "fake",
        model: "fake-1",
        set: null,
        status: error === null ? "answered" : "unresolved",
        outcome: null,
        answers: {},
        bindings,
        warnings: [],
        error,
        outcome_unknown: false,
      },
      log_entries: [
        {
          ts: options.ts ?? SERVER_CLOCK.toISOString(),
          decision_id: SERVER_DECISION_ID,
          role: "primary",
          org: options.logOrg ?? "acme",
          set: null,
          provider: "fake",
          model: "fake-1",
          outcome: null,
          shadow: false,
          answers: {},
          timing_ms: 1,
          error_category: error?.category ?? null,
          outcome_unknown: false,
          request_sha256: null,
          bindings,
        },
      ],
    },
  };
}

describe("review hardening", () => {
  test("a server-chosen org never picks the local state directory", async () => {
    const h = setup();
    const state = join(mkdtempSync(join(root, "state-")), "a", "b");
    h.remote.replies.push(evalReply({ org: "other", logOrg: "../../escape" }));
    const run = await cli(["eval", "--org", "acme"], { harness: h, recorder: fileRecorder(state) as unknown as MemoryRecorder });
    expect(run.code).toBe(0);
    expect(run.json.org).toBe("acme");
    expect(run.json.warnings).toEqual([]);
    expect(readdirSync(state)).toEqual(["acme"]);
    expect(existsSync(join(state, "..", "..", "escape"))).toBe(false);
    const logged = JSON.parse(readFileSync(join(state, "acme", "decisions.jsonl"), "utf8").trim());
    expect(logged.org).toBe("acme");
  });

  test("log entries carry the configured org even when the service reports another", () => {
    const parsed = parseEvalResponse(evalReply({ org: "kidstrong", logOrg: "kidstrong" }).body, { org: "ks" });
    expect(parsed.envelope.org).toBe("ks");
    expect(parsed.logEntries.map((e) => e.org)).toEqual(["ks"]);
  });

  test("a far-future server timestamp is replaced by the local time; a non-ISO one is malformed", async () => {
    const now = Date.parse("2026-12-16T00:00:00Z");
    const future = parseEvalResponse(evalReply({ ts: "2999-01-01T00:00:00.000Z" }).body, { org: "acme", now });
    expect(future.logEntries[0]?.ts).toBe("2026-12-16T00:00:00.000Z");
    const skewed = parseEvalResponse(evalReply({ ts: "2026-12-16T00:01:00.000Z" }).body, { org: "acme", now });
    expect(skewed.logEntries[0]?.ts).toBe("2026-12-16T00:01:00.000Z");
    for (const ts of ["yesterday", "2026-13-45T99:99:99Z", "2026-12-16", 1_700_000_000]) {
      expect(() => parseEvalResponse(evalReply({ ts }).body, { org: "acme", now })).toThrow("malformed");
    }
    const h = setup();
    h.remote.replies.push(evalReply({ ts: "../../x" }));
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(7);
  });

  test("an error envelope with bindings: [] reports the server's category, not a binding mismatch", async () => {
    const h = setup();
    const files = { "summary.txt": summary };
    h.remote.replies.push(evalReply({ error: { category: "policy", message: "missing provider secret" } }));
    const run = await cli(["eval", "--org", "acme", "--bind", "notes=summary.txt"], { harness: h, files });
    expect(run.code).toBe(3);
    expect((run.json.error as { category: string }).category).toBe("policy");
    // A successful envelope must still echo exactly the bindings that were sent.
    h.remote.replies.push(evalReply());
    const ok = await cli(["eval", "--org", "acme", "--bind", "notes=summary.txt"], { harness: h, files });
    expect(ok.code).toBe(7);
    expect((ok.json.error as { message: string }).message).toContain("bindings do not match");
  });

  test("control characters in a server error message are stripped before printing", async () => {
    const h = setup();
    h.remote.replies.push(evalReply({ error: { category: "internal", message: "bad\u001b[2J\u0007thing\u0085\u009b\u007f\nend" } }));
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(9);
    expect((run.json.error as { message: string }).message).toBe("bad[2Jthingend");
    expect(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(run.stdout + run.stderr)).toBe(false);
  });

  test("a token issued for another resource is never sent (exit 3, no request, no refresh)", async () => {
    const h = setup({ token: { resource: "http://127.0.0.1:1" } });
    const run = await cli(["eval", "--org", "acme"], { harness: h });
    expect(run.code).toBe(3);
    expect(run.stderr).toContain('run "decide auth login --org acme"');
    expect(h.remote.requests).toHaveLength(0);
    expect(h.remote.refreshCalls).toBe(0);
  });

  test("--dry-run accepts deadlines above 90000; live calls still refuse them", async () => {
    const h = setup({ url: "http://127.0.0.1:9", token: { route_defaults: { default_provider: "jev", default_model: "jev-1.14.0", extract_model: "clairic" } } });
    const net = noNetwork();
    const evalRun = await cli(["eval", "--org", "acme", "--dry-run", "--deadline-ms", "120000"], { harness: h, fetch: net.fetch });
    expect(evalRun.code).toBe(0);
    const extract = { schema_version: 2, state: "Invoice total: 42 EUR", fields: { total: { type: "number" } } };
    const extractRun = await cli(["extract", "--org", "acme", "--dry-run", "--deadline-ms", "120000"], {
      harness: h,
      fetch: net.fetch,
      stdin: JSON.stringify(extract),
    });
    expect(extractRun.code).toBe(0);
    const dir = mkdtempSync(join(root, "dry-deadline-"));
    writeFileSync(join(dir, "a.md"), "alpha");
    writeFileSync(join(dir, "template.json"), JSON.stringify({ ...request, state: {} }));
    const filesRun = await cli(
      ["eval-files", "--org", "acme", "--dry-run", "--deadline-ms", "120000", "--request", join(dir, "template.json"), join(dir, "a.md")],
      { harness: h, fetch: net.fetch },
    );
    expect(filesRun.code).toBe(0);
    expect(net.calls).toEqual([]);
    const live = await cli(["extract", "--org", "acme", "--deadline-ms", "90001"], { harness: h, fetch: net.fetch, stdin: JSON.stringify(extract) });
    expect(live.code).toBe(2);
    expect(net.calls).toEqual([]);
  });

  test("extract --dry-run uses the cached extraction model, else only GET /v2/route?provider=clairic", async () => {
    const extract = { schema_version: 2, state: "Invoice total: 42 EUR", fields: { total: { type: "number" } } };
    const cached = setup({
      url: "http://127.0.0.1:9",
      token: { route_defaults: { default_provider: "clef", default_model: "clef-2", extract_model: "@cf/cloudflare/clairic" } },
    });
    const net = noNetwork();
    const offline = await cli(["extract", "--org", "acme", "--dry-run"], { harness: cached, fetch: net.fetch, stdin: JSON.stringify(extract) });
    expect(offline.code).toBe(0);
    expect(offline.json.model).toBe("@cf/cloudflare/clairic");
    expect(net.calls).toEqual([]);
    const uncached = setup({ token: { route_defaults: { default_provider: "clef", default_model: "clef-2" } } });
    const online = await cli(["extract", "--org", "acme", "--dry-run"], { harness: uncached, stdin: JSON.stringify(extract) });
    expect(online.code).toBe(0);
    expect(uncached.remote.requests.map((r) => `${r.method} ${r.path} ${JSON.stringify(r.query)}`)).toEqual([
      'GET /v2/route {"provider":"clairic"}',
    ]);
  });
});

describe("decide auth", () => {
  test("status prints token metadata without token values", async () => {
    const h = setup();
    const run = await cli(["auth", "status", "--org", "acme"], { harness: h });
    expect(run.code).toBe(0);
    expect(run.json).toMatchObject({ org: "acme", loggedIn: true, hasRefreshToken: true });
    expect(run.stdout).not.toContain("at-0");
    expect(run.stdout).not.toContain("rt-0");
  });

  test("logout deletes the token file", async () => {
    const h = setup();
    const run = await cli(["auth", "logout", "--org", "acme"], { harness: h });
    expect(run.code).toBe(0);
    expect(run.json).toMatchObject({ removed: true });
    expect(existsSync(h.tokenFile)).toBe(false);
  });

  test("login refuses a non-interactive terminal (exit 3)", async () => {
    const h = setup();
    const run = await cli(["auth", "login", "--org", "acme"], { harness: h, isInteractive: () => false });
    expect(run.code).toBe(3);
    expect(h.remote.requests).toHaveLength(0);
  });

  test("a local organization or an unknown action is refused", async () => {
    const h = setup();
    expect((await cli(["auth", "status", "--org", "local"], { harness: h })).code).toBe(3);
    expect((await cli(["auth", "refresh", "--org", "acme"], { harness: h })).code).toBe(2);
    expect((await cli(["auth", "status", "--org", "acme"], {})).code).toBe(3);
  });

  test("--help prints usage", async () => {
    const run = await cli(["auth", "--help"]);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain("decide auth login");
  });
});

describe("calibration against a remote organization", () => {
  test("retries HTTP 429 with backoff and reads normalized answers from the primary log entry", async () => {
    const h = setup({ steps: [step("answered")] });
    h.remote.replies.push({ status: 429, body: {}, headers: { "retry-after": "0" } });
    h.remote.replies.push({ status: 429, body: {} });
    const org = parseConfig(h.config).remoteOrgs?.acme as RemoteOrgConfig;
    expect(isRemoteOrg(org)).toBe(true);
    const sleeps: number[] = [];
    let paced = 0;
    const call = remoteCall(new RemoteClient(org), { provider: "fake", model: "fake-1" }, {
      pace: async () => {
        paced += 1;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });
    const native: NativeRequest = {
      kind: "native",
      state: { ticket: "x" },
      questions: {
        route: { type: "choice", instructions: "Which team?", criteria: { billing: "b", other: "o" } },
        urgent: { type: "noul", instructions: "Urgent?" },
      },
    } as unknown as NativeRequest;
    const result = await call(native);
    expect(sleeps).toEqual([0, 2000]);
    expect(paced).toBe(3);
    expect(result.model).toBe("fake-1");
    expect(result.answers.route?.type).toBe("choice");
    const body = evalRequests(h).at(-1)?.body as { request: { schema_version: number } };
    expect(body.request.schema_version).toBe(2);
  });

  test("the pacer spaces request starts by 500 ms (2 req/s)", async () => {
    const waits: number[] = [];
    const pace = pacer(500, { now: () => 1_000, sleep: async (ms) => void waits.push(ms) });
    await Promise.all([pace(), pace(), pace()]);
    expect(waits).toEqual([500, 1000]);
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { main, MAX_REQUEST_BYTES, type CliDeps } from "../src/cli.ts";
import type { Envelope } from "../src/envelope.ts";
import { FakeProvider, type FakeStep } from "../src/providers/fake.ts";
import type { FeedbackEntry, LogEntry, Recorder } from "../src/log.ts";
import { ClairicClient } from "../src/providers/clairic.ts";
import type { ExtractRouteResolver, RouteResolver } from "../src/route.ts";
import { unconfiguredRouter } from "../src/route.ts";
import type { ProviderLimits } from "../src/validate.ts";
import fixtures from "./fixtures/fake-steps.json";

const recorded = fixtures as unknown as Record<string, FakeStep>;

function fixture(name: string): FakeStep {
  const step = recorded[name];
  if (step === undefined) throw new Error(`no fixture ${name}`);
  return step;
}

const steps = {
  answered: fixture("answered"),
  hang: fixture("hang"),
};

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

type Run = {
  code: number;
  envelope: Envelope;
  stderr: string;
  provider: FakeProvider;
  logs: LogEntry[];
  captures: unknown[];
};

/** In-memory recorder; `failing` makes every write throw. */
function memoryRecorder(
  failing = false,
): Recorder & { logs: LogEntry[]; captures: unknown[]; feedbacks: FeedbackEntry[] } {
  const logs: LogEntry[] = [];
  const captures: unknown[] = [];
  const feedbacks: FeedbackEntry[] = [];
  return {
    logs,
    captures,
    feedbacks,
    async feedback(entry) {
      feedbacks.push(entry);
    },
    async orgsForDecision(id) {
      return [...new Set(logs.filter((l) => l.decision_id === id).map((l) => l.org ?? ""))];
    },
    async log(entry) {
      if (failing) throw new Error("read-only file system");
      logs.push(entry);
    },
    async capture(_org, payload) {
      if (failing) throw new Error("read-only file system");
      captures.push(payload);
      return "/state/captures/x.json";
    },
  };
}

export function testDeps(overrides: Partial<CliDeps> = {}): CliDeps {
  return {
    readStdin: async () => new Uint8Array(),
    readFile: async () => {
      throw new Error("ENOENT");
    },
    write: () => undefined,
    writeError: () => undefined,
    loadRouter: async () => unconfiguredRouter,
    recorder: memoryRecorder(),
    now: () => 0,
    clock: () => new Date("2026-10-08T12:00:00Z"),
    newId: () => "0199c4a2-5b1e-7c3d-8e4f-0123456789ab",
    cwd: "/work",
    ...overrides,
  };
}

async function run(
  argv: readonly string[],
  options: {
    readonly step?: FakeStep;
    readonly stdin?: string;
    readonly files?: Record<string, string>;
    readonly limits?: ProviderLimits;
    readonly router?: RouteResolver;
    readonly failingRecorder?: boolean;
  } = {},
): Promise<Run> {
  const recorder = memoryRecorder(options.failingRecorder ?? false);
  const provider = new FakeProvider(options.step === undefined ? [] : [options.step], {
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  let stdout = "";
  let stderr = "";
  const encoder = new TextEncoder();
  const router: RouteResolver =
    options.router ?? (async () => ({ org: "test", provider, model: "fake-1", reason: "test" }));
  const deps = testDeps({
    readStdin: async () => encoder.encode(options.stdin ?? JSON.stringify(request)),
    readFile: async (path) => {
      const text = options.files?.[path];
      if (text === undefined) throw new Error(`ENOENT ${path}`);
      return encoder.encode(text);
    },
    write: (text) => {
      stdout += text;
    },
    writeError: (text) => {
      stderr += text;
    },
    loadRouter: async () => router,
    recorder,
  });
  const code = await main(["eval", ...argv], deps);
  return {
    code,
    envelope: JSON.parse(stdout) as Envelope,
    stderr,
    provider,
    logs: recorder.logs,
    captures: recorder.captures,
  };
}

describe("decide eval", () => {
  test("returns normalised answers with exit 0", async () => {
    const { code, envelope } = await run([], { step: steps.answered });
    expect(code).toBe(0);
    expect(envelope.outcome).toBeNull();
    expect(envelope.error).toBeNull();
    expect(envelope.org).toBe("test");
    expect(envelope.provider).toBe("fake");
    expect(envelope.model).toBe("fake-1");
    expect(envelope.usage).toEqual({ input_tokens: 412 });
    const route = envelope.answers.route;
    expect(route?.type === "choice" && route.choice).toBe("billing");
  });

  test("reads the request from --request and applies --bind", async () => {
    const { code, envelope, provider } = await run(["--request", "req.json", "--bind", "evidence.note=note.txt"], {
      step: steps.answered,
      files: { "req.json": JSON.stringify(request), "note.txt": "customer is upset" },
    });
    expect(code).toBe(0);
    expect(envelope.bindings).toHaveLength(1);
    expect(envelope.bindings[0]?.path).toBe("evidence.note");
    expect(provider.calls).toHaveLength(1);
  });

  const failures: [string, number, boolean][] = [
    ["malformed_probabilities", 7, false],
    ["missing_answer", 7, false],
    ["refusal", 7, false],
    ["rate_limited", 5, false],
    ["server_error", 5, false],
    ["connection_lost", 5, true],
  ];
  for (const [name, exit, unknown] of failures) {
    test(`reports ${name} as unresolved with exit ${exit}`, async () => {
      const { code, envelope, stderr } = await run([], { step: fixture(name) });
      expect(code).toBe(exit);
      expect(envelope.outcome).toBe("unresolved");
      expect(envelope.answers).toEqual({});
      expect(envelope.error).not.toBeNull();
      expect(envelope.outcome_unknown).toBe(unknown);
      expect(stderr).toContain("decide:");
    });
  }

  test("turns a hung provider into a deadline failure", async () => {
    const { code, envelope } = await run(["--deadline-ms", "20"], { step: steps.hang });
    expect(code).toBe(6);
    expect(envelope.error?.category).toBe("deadline");
    expect(envelope.outcome_unknown).toBe(true);
  });

  test("refuses oversized input for a truncating provider before calling it", async () => {
    const big = { ...request, state: { ticket: "x".repeat(4000) } };
    const { code, envelope, provider } = await run([], {
      step: steps.answered,
      stdin: JSON.stringify(big),
      limits: { contextTokens: 1000, truncatesInput: true, probabilityTolerance: 0.011 },
    });
    expect(code).toBe(4);
    expect(envelope.error?.category).toBe("capacity");
    expect(provider.calls).toHaveLength(0);
  });

  test("validates and routes without calling the provider on --dry-run", async () => {
    const { code, envelope, provider } = await run(["--dry-run"], { step: steps.answered });
    expect(code).toBe(0);
    expect(envelope.answers).toEqual({});
    expect(envelope.warnings.some((w) => w.startsWith("dry_run"))).toBe(true);
    expect(provider.calls).toHaveLength(0);
  });

  test("is unresolved with exit 3 when no route is configured", async () => {
    const { code, envelope } = await run([], { router: unconfiguredRouter });
    expect(code).toBe(3);
    expect(envelope.error?.category).toBe("policy");
  });

  test("rejects bad input with exit 2 and still writes an envelope", async () => {
    expect((await run([], { stdin: "{not json" })).code).toBe(2);
    expect((await run([], { stdin: JSON.stringify({ set: "claim-check@1", state: {} }) })).code).toBe(2);
    expect((await run(["--deadline-ms", "0"])).code).toBe(2);
    expect((await run(["--unknown-flag"])).code).toBe(2);
    expect((await run(["--request", "missing.json"])).code).toBe(2);
    const oversized = await run([], { stdin: "x".repeat(MAX_REQUEST_BYTES + 1) });
    expect(oversized.code).toBe(2);
    expect(oversized.envelope.outcome).toBe("unresolved");
  });

  test("logs one metadata line per call, without raw state", async () => {
    const { logs } = await run(["--bind", "evidence.note=note.txt"], {
      step: steps.answered,
      files: { "note.txt": "customer is upset" },
    });
    expect(logs).toHaveLength(1);
    const entry = logs[0] as LogEntry;
    expect(entry.org).toBe("test");
    expect(entry.request_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.bindings[0]?.path).toBe("evidence.note");
    expect(JSON.stringify(entry)).not.toContain("customer is upset");
    expect(JSON.stringify(entry)).not.toContain("Refund my last invoice");
  });

  test("logs failures too, with no request digest before validation", async () => {
    const { logs } = await run([], { stdin: "{not json" });
    expect(logs[0]?.error_category).toBe("invalid_input");
    expect(logs[0]?.request_sha256).toBeNull();
  });

  test("hashes equal requests equally regardless of key order", async () => {
    const reordered = { schema_version: 2, questions: request.questions, state: request.state };
    const a = await run([], { step: steps.answered });
    const b = await run([], { step: steps.answered, stdin: JSON.stringify(reordered) });
    expect(a.logs[0]?.request_sha256).toBe(b.logs[0]?.request_sha256 as string);
  });

  test("returns the judgment with a warning when logging fails", async () => {
    const { code, envelope } = await run(["--capture"], { step: steps.answered, failingRecorder: true });
    expect(code).toBe(0);
    expect(envelope.answers.route).toBeDefined();
    expect(envelope.warnings.some((w) => w.startsWith("log_unavailable"))).toBe(true);
    expect(envelope.warnings.some((w) => w.startsWith("capture_unavailable"))).toBe(true);
  });

  test("captures the full request only with --capture", async () => {
    expect((await run([], { step: steps.answered })).captures).toHaveLength(0);
    const { captures, stderr } = await run(["--capture"], { step: steps.answered });
    expect(captures).toHaveLength(1);
    expect(JSON.stringify(captures[0])).toContain("Refund my last invoice");
    expect(stderr).toContain("captured to");
  });
});

describe("decide commands", () => {
  test("version and unknown commands", async () => {
    let out = "";
    let err = "";
    const deps = testDeps({
      write: (t: string) => {
        out += t;
      },
      writeError: (t: string) => {
        err += t;
      },
    });
    expect(await main(["version"], deps)).toBe(0);
    expect(JSON.parse(out)).toEqual({ name: "decide", version: "0.4.2" });
    out = "";
    expect(await main(["--version"], deps)).toBe(0);
    expect(JSON.parse(out)).toEqual({ name: "decide", version: "0.4.2" });
    expect(await main(["bogus"], deps)).toBe(2);
    expect(err).toContain("unknown command");
  });
});

describe("decide eval with a question set file", () => {
  const fixtureDir = join(import.meta.dir, "fixtures/claim-check");
  const files: Record<string, string> = {
    "claim/set.toml": readFileSync(join(fixtureDir, "set.toml"), "utf8"),
    "claim/profiles.toml": readFileSync(join(fixtureDir, "profiles.toml"), "utf8"),
    "summary.txt": "A 40-minute outage affected the EU region.\n",
  };
  const state = { request: "Summarise the incident report", mode: "draft", evidence: { source: "The outage lasted 40 minutes in the EU region." } };
  const setArgs = ["--set-file", "claim/set.toml", "--bind", "evidence.summary=summary.txt"];
  const safe: FakeStep = {
    kind: "answers",
    answers: {
      agreement: { type: "choice", choice: "agrees", probabilities: { agrees: 0.96, conflicts: 0.02, insufficient_evidence: 0.02 }, confidence: 0.94 },
      overclaims: { type: "noul", probability: 0.08 },
    },
  };

  test("returns proceed in shadow mode under the provisional profile", async () => {
    const { code, envelope, provider } = await run(setArgs, { step: safe, stdin: JSON.stringify({ state }), files });
    expect(code).toBe(0);
    expect(envelope.outcome).toBe("proceed");
    expect(envelope).toHaveProperty("calibration_status", "provisional");
    expect(envelope).not.toHaveProperty("shadow");
    expect(envelope.rule_evaluations).toMatchObject([
      { question: "agreement", metric: "choice", operator: "in", observed: "agrees", target: ["conflicts", "insufficient_evidence"], matched: false },
      { question: "agreement", metric: "distribution_concentration", operator: "<", target: 0.5, matched: false },
      { question: "overclaims", metric: "probability", operator: ">=", observed: 0.08, target: 0.5, matched: false },
    ]);
    expect(envelope.set?.name).toBe("claim-check");
    expect(envelope.threshold_profile).toEqual({ id: "provisional", calibrated: false });
    expect(envelope.escalations).toEqual([]);
    expect(Object.keys(provider.requests[0]?.questions ?? {})).toEqual(["agreement", "overclaims"]);
    // decide sends bound files as they are; preparing evidence is the caller's job.
    const sent = provider.requests[0]?.state as { evidence: { summary: string } };
    expect(sent.evidence.summary).toBe(files["summary.txt"] as string);
  });

  test("returns escalate with reasons when a rule matches", async () => {
    const answers = (safe as Extract<FakeStep, { kind: "answers" }>).answers;
    const conflicting: FakeStep = {
      kind: "answers",
      answers: {
        ...answers,
        agreement: { type: "choice", choice: "conflicts", probabilities: { agrees: 0.1, conflicts: 0.88, insufficient_evidence: 0.02 }, confidence: 0.82 },
      },
    };
    const { envelope } = await run(setArgs, { step: conflicting, stdin: JSON.stringify({ state }), files });
    expect(envelope.outcome).toBe("escalate");
    expect(envelope.escalations[0]?.question).toBe("agreement");
  });

  test("reports the set on failures", async () => {
    const { code, envelope } = await run(setArgs, { step: fixture("rate_limited"), stdin: JSON.stringify({ state }), files });
    expect(code).toBe(5);
    expect(envelope.outcome).toBe("unresolved");
    expect(envelope.set?.name).toBe("claim-check");
  });

  test("rejects questions in the body, a missing set file, a missing state field, and the old set reference", async () => {
    expect((await run(setArgs, { stdin: JSON.stringify({ state, questions: request.questions }), files })).code).toBe(2);
    expect((await run(["--set-file", "nope/set.toml"], { stdin: JSON.stringify({ state }), files })).code).toBe(2);
    expect((await run(["--set-file", "claim/set.toml"], { stdin: JSON.stringify({ state }), files })).code).toBe(2);
    expect((await run([], { stdin: JSON.stringify({ set: "claim-check@1", state }), files })).code).toBe(2);
  });
});

describe("decide set-info", () => {
  test("prints the set's digest and profiles", async () => {
    let out = "";
    const fixtureDir = join(import.meta.dir, "fixtures/claim-check");
    const deps = testDeps({
      readFile: async (path) => new TextEncoder().encode(readFileSync(path, "utf8")),
      write: (text) => {
        out += text;
      },
    });
    expect(await main(["set-info", "--set-file", join(fixtureDir, "set.toml")], deps)).toBe(0);
    const info = JSON.parse(out);
    expect(info.set).toBe("claim-check@1");
    expect(info.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(info.questions).toEqual(["agreement", "overclaims"]);
    expect(info.provisional_thresholds).toEqual({ tau_conf: 0.5, tau_overclaim: 0.5 });
    expect(await main(["set-info"], deps)).toBe(2);
  });
});

describe("decide extract", () => {
  test("supports --state-file and --dry-run, and reports policy failure when unconfigured", async () => {
    const extractReq = JSON.stringify({
      schema_version: 2,
      state: "placeholder",
      fields: { invoice_number: { type: "text" } },
    });
    const fakeClient = new ClairicClient({ key: "k", accountId: "0123456789abcdef0123456789abcdef" });
    const extractRouter: ExtractRouteResolver = async () => ({
      org: "work",
      client: fakeClient,
      model: "clairic",
      reason: "--org",
    });
    let out = "";
    const deps = testDeps({
      readStdin: async () => new TextEncoder().encode(extractReq),
      readFile: async (path) => {
        if (path === "invoice.txt") return new TextEncoder().encode("Invoice INV-99");
        throw new Error(`unexpected file ${path}`);
      },
      write: (text) => {
        out += text;
      },
      loadExtractRouter: async () => extractRouter,
    });
    expect(await main(["extract", "--state-file", "invoice.txt", "--dry-run"], deps)).toBe(0);
    const dry = JSON.parse(out);
    expect(dry.kind).toBe("extract");
    expect(dry.provider).toBe("clairic");
    expect(dry.status).toBe("answered");
    expect(dry.warnings).toContain("dry_run: no provider call was made");

    let outUnconfigured = "";
    const depsNoExtract = testDeps({
      readStdin: async () => new TextEncoder().encode(extractReq),
      write: (text) => {
        outUnconfigured += text;
      },
    });
    expect(await main(["extract"], depsNoExtract)).toBe(3);
    expect(JSON.parse(outUnconfigured).status).toBe("unresolved");
  });

  test("subcommand --help prints usage and exits 0 without minting a decision_id", async () => {
    let out = "";
    let ids = 0;
    const deps = testDeps({
      write: (text) => {
        out += text;
      },
      newId: () => {
        ids += 1;
        return "01960000-0000-7000-8000-000000000001";
      },
    });
    expect(await main(["eval", "--help"], deps)).toBe(0);
    expect(await main(["extract", "-h"], deps)).toBe(0);
    expect(ids).toBe(0);
    expect(out).toContain("Usage: decide <command>");
  });
});

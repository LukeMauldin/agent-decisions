import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliDeps } from "../src/cli.ts";
import { exampleRequest, parseNativeRequest, nativeRequestV2 } from "../src/contract.ts";
import { fileRecorder } from "../src/file-recorder.ts";
import type { LogEntry } from "../src/log.ts";
import { capabilities } from "../src/capabilities.ts";
import { validateForProvider, validateRequest } from "../src/validate.ts";
import { normalizeAnswers } from "../src/answers.ts";
import { parseSystemOneAnswers, parseUsage } from "../src/providers/parse.ts";
import { parseOpenAiAnswers } from "../src/providers/openai.ts";
import { FakeProvider } from "../src/providers/fake.ts";

async function invoke(args: string[], body: unknown, extra: Partial<CliDeps> = {}) {
  let out = "";
  const calls = { router: 0, logs: 0 };
  const deps: CliDeps = {
    readStdin: async () => new TextEncoder().encode(JSON.stringify(body)),
    readFile: async () => {
      throw Error("not provided");
    },
    write: (t) => {
      out += t;
    },
    writeError: () => {},
    loadRouter: async () => {
      calls.router++;
      throw Error("offline command accessed routing");
    },
    recorder: {
      log: async () => {
        calls.logs++;
      },
      capture: async () => "",
      feedback: async () => {},
      orgsForDecision: async () => [],
    },
    now: () => 0,
    clock: () => new Date("2026-11-07T12:00:00Z"),
    newId: () => "0199c4a2-5b1e-7c3d-8e4f-0123456789ab",
    cwd: "/tmp",
    ...extra,
  };
  const code = await main(args, deps);
  return { code, value: JSON.parse(out), calls };
}

test("every generated example validates offline; legacy requests require explicit migration", async () => {
  for (const type of ["predicate", "choice", "score"]) {
    const e = await invoke(["example", "--type", type], null);
    expect(e.code).toBe(0);
    const v = await invoke(["validate", "--provider", "openai"], e.value);
    expect(v.code).toBe(0);
    expect(v.calls).toEqual({ router: 0, logs: 0 });
    expect(v.value.not_checked).toContain("semantic_correctness");
  }
  const legacy = { state: { x: 1 }, questions: { q: { type: "noul", instructions: "Does state.x equal one?" } } };
  expect((await invoke(["validate"], legacy)).code).toBe(2);
  const migrated = await invoke(["migrate"], legacy);
  expect(migrated.value).toEqual({
    schema_version: 2,
    state: { x: 1 },
    questions: { q: { type: "predicate", question: "Does state.x equal one?" } },
  });
  expect(parseNativeRequest(migrated.value)).toEqual(validateRequest(legacy));
  expect(nativeRequestV2(parseNativeRequest(migrated.value))).toEqual(migrated.value);
  expect((await invoke(["validate"], { ...migrated.value, extra: true })).code).toBe(2);
});

test("OpenAI documented boundaries reject 401 questions and 11 Score levels, accept endpoints", async () => {
  const q = { type: "predicate", question: "Is state.text empty?" };
  const packet = (n: number) => ({
    schema_version: 2,
    state: { text: "" },
    questions: Object.fromEntries(Array.from({ length: n }, (_, i) => ["q" + i, q])),
  });
  expect((await invoke(["validate", "--provider", "openai"], packet(400))).code).toBe(0);
  expect((await invoke(["validate", "--provider", "openai"], packet(401))).code).toBe(2);
  const levels = (n: number) => ({
    schema_version: 2,
    state: "x",
    questions: {
      q: { type: "score", question: "Which level?", levels: Array.from({ length: n }, (_, i) => `Level ${i}`) },
    },
  });
  expect((await invoke(["validate", "--provider", "openai"], levels(10))).code).toBe(0);
  expect((await invoke(["validate", "--provider", "openai"], levels(11))).code).toBe(2);
  const openAiCaps = capabilities("openai");
  if (openAiCaps.kind !== "eval") throw new Error("expected eval capabilities");
  expect(() => validateForProvider(parseNativeRequest(packet(401)), "openai", openAiCaps.limits)).toThrow(
    "400",
  );
});

test("Gemini rejects dotted question IDs and Clairic extract example validates offline", async () => {
  const dotted = {
    schema_version: 2,
    state: "hello",
    questions: { "a.b": { type: "predicate", question: "Is state non-empty?" } },
  };
  expect((await invoke(["validate", "--provider", "gemini"], dotted)).code).toBe(2);
  expect((await invoke(["validate", "--provider", "clef"], dotted)).code).toBe(0);

  const ext = await invoke(["example", "--type", "extract"], null);
  expect(ext.code).toBe(0);
  const v = await invoke(["validate", "--provider", "clairic"], ext.value);
  expect(v.code).toBe(0);
  expect(v.value.kind).toBe("extract");
  expect(v.value.provider).toBe("clairic");

  const cmp = await invoke(["example", "--type", "compare"], null);
  expect(cmp.code).toBe(0);
  const report = await invoke(["compare"], cmp.value);
  expect(report.code).toBe(0);
  expect(report.value.cohorts.representative.judges.judge_a.cascade.total_errors).toBe(0);
});

test("publicEnvelope sorts choice probabilities keys deterministically", async () => {
  const provider = new FakeProvider([
    {
      kind: "answers",
      answers: {
        topic: {
          type: "choice",
          choice: "refund",
          probabilities: { refund: 0.9, other: 0.1 },
          confidence: 0.8,
        },
      },
    },
  ]);
  const r = await invoke(["eval"], exampleRequest("choice"), {
    loadRouter: async () => async () => ({ org: "acme", provider, model: "fake-1", reason: "test" }),
  });
  expect(r.code).toBe(0);
  expect(Object.keys(r.value.answers.topic.probabilities)).toEqual(["other", "refund"]);
});

test("public eval output identifies predicates and concentration without claiming calibration", async () => {
  const provider = new FakeProvider([
    { kind: "answers", answers: { refund_requested: { type: "noul", probability: 0.9 } } },
  ]);
  const r = await invoke(["eval"], exampleRequest("predicate"), {
    loadRouter: async () => async () => ({ org: "acme", provider, model: "fake-1", reason: "test" }),
  });
  expect(r.code).toBe(0);
  expect(r.value.schema_version).toBe(2);
  expect(r.value.calibration_status).toBe("not_applicable");
  expect(r.value).not.toHaveProperty("shadow");
  expect(r.value.request_sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(r.value.answers.refund_requested).toMatchObject({
    type: "predicate",
    probability: 0.9,
    distribution_concentration: 0.8,
  });
  expect(r.value.answers.refund_requested).not.toHaveProperty("confidence_derived");
});

test("cache counters are components of the unchanged input total", () => {
  expect(
    parseUsage({
      input_tokens: 1200,
      output_tokens: 5,
      input_tokens_details: { cached_tokens: 1024, cache_write_tokens: 50 },
    }),
  ).toEqual({ input_tokens: 1200, output_tokens: 5, cached_input_tokens: 1024, cache_write_input_tokens: 50 });
  expect(parseUsage({ input_tokens: 10, input_tokens_details: { cached_tokens: -1 } })).toEqual({ input_tokens: 10 });
});

test("question feedback persists packet-bound labels separately from outcome approvals and validates the label domain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "decide-label-"));
  try {
    const recorder = fileRecorder(dir);
    const id = "0199c4a2-5b1e-7c3d-8e4f-0123456789ab";
    const questions = validateRequest({
      state: "x",
      questions: {
        p: { type: "noul", instructions: "p?" },
        c: { type: "choice", instructions: "c?", criteria: { yes: "yes", no: "no" } },
        s: { type: "score", instructions: "s?", criteria: ["low", "high"] },
      },
    }).questions;
    const answers = normalizeAnswers(
      questions,
      {
        p: { type: "noul", probability: 0.8 },
        c: { type: "choice", choice: "yes", probabilities: { yes: 0.8, no: 0.2 }, confidence: null },
        s: { type: "score", score: 0.8, probabilities: { "0": 0.2, "1": 0.8 }, confidence: null },
      },
      0.01,
    );
    const entry: LogEntry = {
      ts: "2026-11-07T12:00:00Z",
      decision_id: id,
      role: "primary",
      org: "acme",
      set: null,
      provider: "fake",
      model: "fake",
      outcome: null,
      shadow: false,
      answers,
      timing_ms: 0,
      error_category: null,
      outcome_unknown: false,
      request_sha256: "a".repeat(64),
      bindings: [],
    };
    await recorder.log(entry);
    const args = (q: string, label: string, hash = "a".repeat(64)) => [
      "feedback",
      "--id",
      id,
      "--question",
      q,
      "--label",
      label,
      "--source",
      "independent adjudication fixture",
      "--request-sha256",
      hash,
    ];
    for (const [q, label] of [
      ["p", "true"],
      ["c", '"yes"'],
      ["s", "1"],
      ["p", "null"],
    ])
      expect((await invoke(args(q as string, label as string), null, { recorder })).code).toBe(0);
    for (const [q, label] of [
      ["p", '"true"'],
      ["c", '"missing"'],
      ["s", "2"],
      ["absent", "true"],
    ])
      expect((await invoke(args(q as string, label as string), null, { recorder })).code).toBe(2);
    expect((await invoke(args("p", "true", "b".repeat(64)), null, { recorder })).code).toBe(2);
    expect((await invoke([...args("p", "true"), "--expected", "proceed"], null, { recorder })).code).toBe(2);
    const path = join(dir, "acme/question-feedback.jsonl");
    const labels = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    expect(labels).toHaveLength(4);
    expect(labels[0]).toMatchObject({ decision_id: id, request_sha256: "a".repeat(64), question: "p", label: true });
    expect(labels[3].label).toBeNull();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "acme/feedback.jsonl"))).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("valid prototype-like question and option names are retained as data", () => {
  const request = parseNativeRequest(
    JSON.parse(
      '{"schema_version":2,"state":"x","questions":{"__proto__":{"type":"choice","question":"Which label fits state?","options":{"__proto__":"First label","other":"Second label"}}}}',
    ),
  );
  expect(Object.keys(request.questions)).toEqual(["__proto__"]);
  const raw = parseSystemOneAnswers(
    JSON.parse(
      '{"__proto__":{"type":"choice","choice":"__proto__","probabilities":{"__proto__":0.9,"other":0.1},"confidence":null}}',
    ),
  );
  const answers = normalizeAnswers(request.questions, raw, 0.01);
  expect(Object.keys(answers)).toEqual(["__proto__"]);
  const answer = answers["__proto__"];
  expect(answer?.type === "choice" && answer.choice).toBe("__proto__");

  const openAiRaw = parseOpenAiAnswers([
    {
      type: "choice",
      name: "__proto__",
      choice: "__proto__",
      probabilities: [
        { value: "__proto__", probability: 0.9 },
        { value: "other", probability: 0.1 },
      ],
      confidence: null,
    },
  ]);
  const openAiAnswers = normalizeAnswers(request.questions, openAiRaw, 0.01);
  expect(Object.keys(openAiAnswers)).toEqual(["__proto__"]);
  const oa = openAiAnswers["__proto__"];
  expect(oa?.type === "choice" && oa.choice).toBe("__proto__");
});

test("capability lookup rejects unconfigured and inherited provider names", () => {
  for (const name of ["unknown", "constructor", "__proto__", "toString"])
    expect(() => capabilities(name)).toThrow("--provider");
});

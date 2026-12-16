#!/usr/bin/env bun
/**
 * Calibration harness for any question set.
 *
 *   bun scripts/calibrate.ts check  --suite DIR
 *   bun scripts/calibrate.ts run    --suite DIR [--models label,label] [--repeats 3] [--concurrency 6] [--config FILE]
 *   bun scripts/calibrate.ts report --suite DIR
 *   bun scripts/calibrate.ts sample --suite DIR [--fraction 0.2] [--seed 20261008] [--include id,id]
 *
 * A suite (scripts/suite.ts) supplies the set file, prepared cases with expected
 * outcomes, and the models to run. `run` routes each model through decide's
 * config, so keys stay inside decide, and appends every normalised answer to
 * <suite>/runs/<label>.jsonl. Each record carries the set digest and a hash of
 * the case state (not its labels), so relabelling never forces new calls and a
 * content change does. `check`, `report`, and `sample` work offline.
 *
 * Estimation method:
 *  - production makes one call with options in set order, so the primary
 *    estimate is per call over order-0 calls; reversed order is a robustness check;
 *  - thresholds minimise misses first, then false escalations; ties take the
 *    most cautious (highest) thresholds;
 *  - unresolved calls are reported, and excluded from both rates.
 * `run` submits suite evidence to configured providers and incurs usage charges;
 * run it only on synthetic or explicitly authorized cases.
 *
 * A model whose org has `mode = "remote"` is evaluated through the hosted
 * service's POST /v2/eval (signed in with `decide auth login`), paced to at
 * most 2 requests per second, retrying HTTP 429 with backoff.
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { normalizeAnswers } from "../src/answers.ts";
import { nativeRequestV2 } from "../src/contract.ts";
import { defaultConfigPath, isRemoteOrg, orgNamed } from "../src/config.ts";
import { loadConfig } from "../src/config-file.ts";
import { DecideError } from "../src/errors.ts";
import { evaluate } from "../src/execute.ts";
import { parseJsonl } from "../src/file-recorder.ts";
import { pacer, RemoteClient, RemoteHttpError } from "../src/remote.ts";
import { configRouter } from "../src/route.ts";
import { escalationsFor, validateSetState, type Profile, type QuestionSet } from "../src/sets.ts";
import type { Answer, ChoiceQuestion, NativeRequest, ProviderAnswer, Questions } from "../src/types.ts";
import { caseHash, loadSuite, servesCase, type Suite, type SuiteCase } from "./suite.ts";

/** Default per-call deadline in milliseconds. */
const DEADLINE_MS = 10_000;
/** Remote pacing: at most 2 requests per second (120 per minute). */
export const REMOTE_MIN_INTERVAL_MS = 500;
/** Attempts for one remote call that keeps hitting HTTP 429. */
export const REMOTE_RATE_LIMIT_ATTEMPTS = 6;

/** One evaluation as calibration records it. */
export type CallResult = { readonly answers: Record<string, Answer>; readonly model: string };
export type CallFn = (request: NativeRequest) => Promise<CallResult>;

/**
 * Evaluate through a remote organization's POST /v2/eval. Requests go as
 * native v2 packets (so reversed option orders are kept), every start waits on
 * the shared pacer, and HTTP 429 waits for Retry-After or an exponential
 * backoff (1 s, 2 s, 4 s, ... capped at 30 s) before retrying. The normalized
 * answers come from the primary log entry the service returns.
 */
export function remoteCall(
  client: RemoteClient,
  target: { readonly provider: string; readonly model: string },
  options: {
    readonly pace: () => Promise<void>;
    readonly sleep?: (ms: number) => Promise<void>;
    readonly deadlineMs?: number;
    readonly attempts?: number;
  },
): CallFn {
  const sleep = options.sleep ?? ((ms: number) => Bun.sleep(ms));
  const attempts = options.attempts ?? REMOTE_RATE_LIMIT_ATTEMPTS;
  return async (request) => {
    for (let attempt = 1; ; attempt += 1) {
      await options.pace();
      try {
        const { envelope, logEntries } = await client.eval({
          request: nativeRequestV2(request),
          provider: target.provider,
          model: target.model,
          deadline_ms: options.deadlineMs ?? DEADLINE_MS,
          bindings_meta: [],
        });
        if (envelope.error !== null) throw new DecideError(envelope.error.category, envelope.error.message);
        const primary = logEntries.find((entry) => entry.role === "primary");
        if (primary === undefined) throw new DecideError("invalid_response", "remote service returned no primary log entry");
        return { answers: { ...primary.answers }, model: envelope.model ?? target.model };
      } catch (error) {
        if (error instanceof RemoteHttpError && error.status === 429 && attempt < attempts) {
          await sleep(error.retryAfterMs ?? Math.min(1_000 * 2 ** (attempt - 1), 30_000));
          continue;
        }
        throw error;
      }
    }
  };
}
const GRID = Array.from({ length: 96 }, (_, i) => (95 - i) / 100);

export type CallRecord = {
  readonly case: string;
  readonly case_sha256?: string;
  readonly repeat: number;
  /** 0: options in set order (production); 1: options reversed. */
  readonly perm: number;
  readonly set_digest: string;
  readonly model: string;
  readonly ms: number;
  readonly attempts?: number;
  readonly answers?: Record<string, Answer>;
  readonly error?: { readonly category: string; readonly message: string };
};

/** Reverse the option order of Choice questions to measure order sensitivity. */
function permute(questions: Questions, perm: number): Questions {
  if (perm === 0) return questions;
  const result: Record<string, Questions[string]> = Object.create(null);
  for (const [id, question] of Object.entries(questions)) {
    result[id] =
      question.type === "choice"
        ? ({ ...question, criteria: Object.fromEntries(Object.entries(question.criteria).reverse()) } satisfies ChoiceQuestion)
        : question;
  }
  return result;
}

export async function readRecords(file: string): Promise<CallRecord[]> {
  const handle = Bun.file(file);
  if (!(await handle.exists())) return [];
  return parseJsonl<CallRecord>(await handle.bytes());
}

/** The latest record per (case, repeat, perm) whose set digest and case state are current. */
export function currentRecords(suite: Suite, records: readonly CallRecord[]): CallRecord[] {
  const hashes = new Map(suite.cases.map((c) => [c.id, caseHash(c)]));
  const latest = new Map<string, CallRecord>();
  for (const record of records) {
    if (record.set_digest !== suite.set.digest) continue;
    if (record.case_sha256 !== hashes.get(record.case)) continue;
    latest.set(`${record.case}/${record.repeat}/${record.perm}`, record);
  }
  return [...latest.values()];
}

/** Threshold names in profile order; the grid search supports one or two. */
export function thresholdNames(set: QuestionSet): string[] {
  const names = Object.keys(set.provisional.thresholds);
  if (names.length === 0 || names.length > 2) {
    throw new Error(`calibration supports sets with one or two thresholds; ${set.name} has ${names.length}`);
  }
  return names;
}

export function profileOf(thresholds: Readonly<Record<string, number>>): Profile {
  return { id: "candidate", calibrated: false, thresholds: { ...thresholds } };
}

/** Every threshold setting on a 0.01 grid from 0.95 down, so earlier settings are the more cautious. */
export function grid(names: readonly string[]): Record<string, number>[] {
  const [first, second] = names as [string, string | undefined];
  if (second === undefined) return GRID.map((v) => ({ [first]: v }));
  return GRID.flatMap((a) => GRID.map((b) => ({ [first]: a, [second]: b })));
}

export type Tally = {
  readonly worthyCalls: number;
  readonly okCalls: number;
  readonly unresolved: number;
  readonly missed: readonly CallRecord[];
  readonly falseEscalations: readonly CallRecord[];
};

/** Per-call outcomes; unresolved calls are counted but excluded from both rates. */
export function tally(set: QuestionSet, records: readonly CallRecord[], byId: ReadonlyMap<string, SuiteCase>, profile: Profile): Tally {
  let worthyCalls = 0;
  let okCalls = 0;
  let unresolved = 0;
  const missed: CallRecord[] = [];
  const falseEscalations: CallRecord[] = [];
  for (const record of records) {
    const testCase = byId.get(record.case);
    if (testCase === undefined) continue;
    if (record.answers === undefined) {
      unresolved += 1;
      continue;
    }
    const escalated = escalationsFor(set, record.answers, profile).length > 0;
    if (testCase.expected === "escalate") {
      worthyCalls += 1;
      if (!escalated) missed.push(record);
    } else {
      okCalls += 1;
      if (escalated) falseEscalations.push(record);
    }
  }
  return { worthyCalls, okCalls, unresolved, missed, falseEscalations };
}

/** Lexicographic: fewer misses, then fewer false escalations; ties keep the earlier (more cautious) setting. */
export function chooseThresholds(
  set: QuestionSet,
  records: readonly CallRecord[],
  byId: ReadonlyMap<string, SuiteCase>,
): { thresholds: Record<string, number>; tally: Tally } {
  let best: { thresholds: Record<string, number>; tally: Tally } | undefined;
  for (const thresholds of grid(thresholdNames(set))) {
    const current = tally(set, records, byId, profileOf(thresholds));
    if (
      best === undefined ||
      current.missed.length < best.tally.missed.length ||
      (current.missed.length === best.tally.missed.length && current.falseEscalations.length < best.tally.falseEscalations.length)
    ) {
      best = { thresholds, tally: current };
    }
  }
  if (best === undefined) throw new Error("no thresholds evaluated");
  return best;
}

/** Confident answers matching a case's labels, for checking labels against the set's rules. */
export function labelledAnswers(set: QuestionSet, labels: Readonly<Record<string, string | boolean>>): Record<string, Answer> | undefined {
  const raw: Record<string, ProviderAnswer> = Object.create(null);
  for (const [id, question] of Object.entries(set.questions)) {
    const label = labels[id];
    if (question.type === "choice" && typeof label === "string") {
      const options = Object.keys(question.criteria);
      raw[id] = { type: "choice", choice: label, probabilities: Object.fromEntries(options.map((o) => [o, o === label ? 1 : 0])), confidence: 1 };
    } else if (question.type === "noul" && typeof label === "boolean") {
      raw[id] = { type: "noul", probability: label ? 1 : 0 };
    } else {
      return undefined;
    }
  }
  return normalizeAnswers(set.questions, raw, 0.011);
}

/** Offline consistency check: valid states, and labels that agree with the expected outcome under the set's rules. */
export function checkSuite(suite: Suite): string[] {
  const problems: string[] = [];
  for (const testCase of suite.cases) {
    try {
      validateSetState(suite.set, testCase.state);
    } catch (error) {
      problems.push(`${testCase.id}: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (testCase.labels === undefined) continue;
    let answers: Record<string, Answer> | undefined;
    try {
      answers = labelledAnswers(suite.set, testCase.labels);
    } catch (error) {
      problems.push(`${testCase.id}: labels: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    if (answers === undefined) {
      problems.push(`${testCase.id}: labels must give an option for every choice question and true/false for every noul question`);
      continue;
    }
    const escalated = escalationsFor(suite.set, answers, suite.set.provisional).length > 0;
    if (escalated !== (testCase.expected === "escalate")) {
      problems.push(`${testCase.id}: labels imply ${escalated ? "escalate" : "proceed"} but expected is ${testCase.expected}`);
    }
  }
  return problems;
}

function parsePositiveInt(flag: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${flag} must be an integer from 1 to ${max}`);
  }
  return value;
}

async function run(suite: Suite, values: Record<string, string | undefined>): Promise<void> {
  const repeats = parsePositiveInt("--repeats", values.repeats, 3, 100);
  const concurrency = parsePositiveInt("--concurrency", values.concurrency, 6, 64);
  const wanted = values.models?.split(",");
  const models = suite.models.filter((m) => wanted === undefined || wanted.includes(m.label));
  if (wanted !== undefined && models.length !== wanted.length) throw new Error(`unknown model label in --models ${values.models}`);
  const config = await loadConfig(values.config ?? process.env.DECIDE_CONFIG ?? defaultConfigPath());
  const route = configRouter(config);
  // One pacer for every remote call in this run, across models and workers.
  const pace = pacer(REMOTE_MIN_INTERVAL_MS);
  await mkdir(suite.runsDir, { recursive: true });
  for (const model of models) {
    const org = orgNamed(config, model.org);
    let call: CallFn;
    let routedModel: string;
    if (org !== undefined && isRemoteOrg(org)) {
      routedModel = model.model;
      call = remoteCall(new RemoteClient(org), { provider: model.provider, model: model.model }, { pace });
    } else {
      const routed = await route({ org: model.org, provider: model.provider, model: model.model, cwd: process.cwd() });
      routedModel = routed.model;
      call = async (request) => {
        const result = await evaluate(request, routed.provider, { model: routed.model, deadlineMs: DEADLINE_MS });
        return { answers: result.answers, model: result.model };
      };
    }
    const file = join(suite.runsDir, `${model.label}.jsonl`);
    const done = new Set(
      currentRecords(suite, await readRecords(file))
        .filter((r) => r.answers !== undefined)
        .map((r) => `${r.case}/${r.repeat}/${r.perm}`),
    );
    const queue: { testCase: SuiteCase; repeat: number; perm: number }[] = [];
    for (const testCase of suite.cases.filter((c) => servesCase(model.org, c))) {
      for (let repeat = 0; repeat < repeats; repeat += 1) {
        for (const perm of [0, 1]) {
          if (!done.has(`${testCase.id}/${repeat}/${perm}`)) queue.push({ testCase, repeat, perm });
        }
      }
    }
    process.stdout.write(`${model.label}: ${queue.length} calls to make (${done.size} current records kept)\n`);
    let completed = 0;
    let failures = 0;
    const worker = async (): Promise<void> => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
        const state = validateSetState(suite.set, item.testCase.state);
        const request = { kind: "native" as const, state, questions: permute(suite.set.questions, item.perm) };
        const base = {
          case: item.testCase.id,
          case_sha256: caseHash(item.testCase),
          repeat: item.repeat,
          perm: item.perm,
          set_digest: suite.set.digest,
        };
        let record: CallRecord | undefined;
        for (let attempt = 1; record === undefined; attempt += 1) {
          const started = performance.now();
          try {
            const result = await call(request);
            record = { ...base, model: result.model, ms: Math.round(performance.now() - started), attempts: attempt, answers: result.answers };
          } catch (error) {
            const decideError = error instanceof DecideError ? error : new DecideError("internal", String(error));
            // Rate limits are re-queued by the harness; decide itself never retries.
            if (decideError.category === "unavailable" && attempt < 5) {
              await Bun.sleep(5_000 * attempt);
              continue;
            }
            failures += 1;
            record = {
              ...base,
              model: routedModel,
              ms: Math.round(performance.now() - started),
              attempts: attempt,
              error: { category: decideError.category, message: decideError.message },
            };
          }
        }
        await appendFile(file, `${JSON.stringify(record)}\n`);
        completed += 1;
        if (completed % 100 === 0) process.stdout.write(`${model.label}: ${completed} done, ${failures} failed\n`);
      }
    };
    await Promise.all(Array.from({ length: concurrency }, worker));
    process.stdout.write(`${model.label}: finished, ${completed} recorded, ${failures} failed\n`);
  }
}

// ---------- offline analysis ----------

function wilson(successes: number, n: number): [number, number] {
  if (n === 0) return [0, 1];
  const z = 1.96;
  const p = successes / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function rate(part: number, whole: number): string {
  const [low, high] = wilson(part, whole);
  return `${part}/${whole} = ${pct(whole === 0 ? 0 : part / whole)} (95% CI ${pct(low)}–${pct(high)})`;
}

function casesOf(records: readonly CallRecord[]): string {
  const counts = new Map<string, number>();
  for (const record of records) counts.set(record.case, (counts.get(record.case) ?? 0) + 1);
  return counts.size === 0 ? "none" : [...counts].sort(([a], [b]) => a.localeCompare(b)).map(([id, n]) => `${id}×${n}`).join(", ");
}

function choiceQuestions(set: QuestionSet): [string, ChoiceQuestion][] {
  return Object.entries(set.questions).filter((entry): entry is [string, ChoiceQuestion] => entry[1].type === "choice");
}

function brier(records: readonly CallRecord[], byId: ReadonlyMap<string, SuiteCase>, id: string, question: ChoiceQuestion): number {
  let total = 0;
  let n = 0;
  for (const record of records) {
    const expected = byId.get(record.case)?.labels?.[id];
    const answer = record.answers?.[id];
    if (typeof expected !== "string" || answer === undefined || answer.type !== "choice") continue;
    for (const option of Object.keys(question.criteria)) {
      total += ((answer.probabilities[option] ?? 0) - (option === expected ? 1 : 0)) ** 2;
    }
    n += 1;
  }
  return n === 0 ? Number.NaN : total / n;
}

function confusion(records: readonly CallRecord[], byId: ReadonlyMap<string, SuiteCase>, id: string, question: ChoiceQuestion): string[] {
  const options = Object.keys(question.criteria);
  const counts = new Map<string, number>();
  for (const record of records) {
    const expected = byId.get(record.case)?.labels?.[id];
    const answer = record.answers?.[id];
    if (typeof expected !== "string" || answer === undefined || answer.type !== "choice") continue;
    const key = `${expected}|${answer.choice}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [
    `| label \\ answer | ${options.join(" | ")} |`,
    `|---|${options.map(() => "---").join("|")}|`,
    ...options.map((label) => `| ${label} | ${options.map((answer) => counts.get(`${label}|${answer}`) ?? 0).join(" | ")} |`),
  ];
}

/**
 * Escalation-worthy calls caught only by a threshold rule: no choice rule fired,
 * so the catch depends on a threshold margin rather than a correct answer.
 */
function rescues(set: QuestionSet, records: readonly CallRecord[], byId: ReadonlyMap<string, SuiteCase>, profile: Profile): string {
  const rescued: string[] = [];
  for (const record of records) {
    const testCase = byId.get(record.case);
    const answers = record.answers;
    if (testCase === undefined || answers === undefined || testCase.expected !== "escalate") continue;
    if (escalationsFor(set, answers, profile).length === 0) continue;
    const byChoice = set.rules.some((rule) => {
      const answer = answers[rule.question];
      return rule.rule === "choice_in" && answer?.type === "choice" && rule.options.includes(answer.choice);
    });
    if (byChoice) continue;
    const margins = set.rules.flatMap((rule) => {
      const answer = answers[rule.question];
      if (rule.rule === "confidence_below" && answer !== undefined && answer.type !== "noul") {
        const tau = profile.thresholds[rule.threshold] as number;
        return answer.confidence_derived < tau ? [`${rule.question} ${answer.confidence_derived.toFixed(2)}<${tau}`] : [];
      }
      if (rule.rule === "probability_at_least" && answer?.type === "noul") {
        const tau = profile.thresholds[rule.threshold] as number;
        return answer.probability >= tau ? [`${rule.question} ${answer.probability.toFixed(2)}>=${tau}`] : [];
      }
      return [];
    });
    rescued.push(`${record.case} (${margins.join(", ")})`);
  }
  return rescued.length === 0 ? "none" : [...new Set(rescued)].sort().join("; ");
}

function formatThresholds(thresholds: Readonly<Record<string, number>>): string {
  return Object.entries(thresholds)
    .map(([name, value]) => `${name} = ${value}`)
    .join(", ");
}

async function report(suite: Suite): Promise<void> {
  const { set } = suite;
  const names = thresholdNames(set);
  const tuneCases = suite.cases.filter((c) => c.split === "tune");
  const holdCases = suite.cases.filter((c) => c.split === "holdout");
  const worthyCount = (cases: readonly SuiteCase[]) => cases.filter((c) => c.expected === "escalate").length;
  const reportPath = join(suite.dir, "report.md");
  const lines: string[] = [
    `# ${set.name}@${set.version} calibration report`,
    "",
    `Set digest \`${set.digest}\`. Tuning: ${tuneCases.length} cases (${worthyCount(tuneCases)} escalation-worthy). Blind holdout: ${holdCases.length} cases (${worthyCount(holdCases)} escalation-worthy), labelled before any model saw them.`,
    "",
    "**Read these numbers as optimistic.** The cases are synthetic or sanitised from real sessions, and the same author wrote the",
    "questions, cases, and labels. This measures in-distribution agreement, not performance on real use; real shadow data",
    "joined to feedback by decision ID is the evidence for leaving shadow mode.",
    "",
    "Method:",
    "- **Production estimate:** per call, options in set order (order 0), 3 repeats per case. Reversed order (order 1) is a robustness check only.",
    `- **Thresholds** (${names.map((n) => `\`${n}\``).join(", ")}): chosen on the tuning split, minimising misses first and then false escalations; ties take the highest (most cautious) thresholds.`,
    "- **Unresolved calls** are reported and excluded from both rates.",
    "- **Intervals** are Wilson 95% over calls. Calls of one case are correlated, so the effective sample is closer to the case count.",
    "- **Rescues** are escalation-worthy calls caught only by a threshold rule; they depend on a threshold margin rather than a correct answer.",
    "",
  ];
  for (const model of suite.models) {
    // Score each model only on cases from the company it serves.
    const byId = new Map(suite.cases.filter((c) => servesCase(model.org, c)).map((c) => [c.id, c]));
    const records = currentRecords(suite, await readRecords(join(suite.runsDir, `${model.label}.jsonl`))).filter((r) => byId.has(r.case));
    if (records.length === 0) continue;
    const order0 = records.filter((r) => r.perm === 0);
    const order1 = records.filter((r) => r.perm === 1);
    const inSplit = (rs: readonly CallRecord[], split: "tune" | "holdout") => rs.filter((r) => byId.get(r.case)?.split === split);
    const chosen = chooseThresholds(set, inSplit(order0, "tune"), byId);
    const profile = profileOf(chosen.thresholds);
    const hold0 = tally(set, inSplit(order0, "holdout"), byId, profile);
    const tune1 = tally(set, inSplit(order1, "tune"), byId, profile);
    const hold1 = tally(set, inSplit(order1, "holdout"), byId, profile);
    const flips = new Set<string>();
    const answersByCase = new Map<string, Set<string>>();
    for (const record of records) {
      if (record.answers === undefined) continue;
      for (const [id] of choiceQuestions(set)) {
        const answer = record.answers[id];
        if (answer?.type !== "choice") continue;
        const key = `${record.case}/${id}`;
        const seen = answersByCase.get(key) ?? new Set<string>();
        seen.add(answer.choice);
        answersByCase.set(key, seen);
        if (seen.size > 1) flips.add(key);
      }
    }
    const latency = records.map((r) => r.ms).sort((a, b) => a - b);
    const median = latency[Math.floor(latency.length / 2)] ?? 0;
    const p95 = latency[Math.floor(latency.length * 0.95)] ?? 0;
    const unresolved = records.filter((r) => r.answers === undefined).length;
    // Diagnostic: holdout outcomes with every threshold at the same value. Not used for selection.
    const sensitivity = [0, 0.2, 0.3, 0.4, 0.5, 0.6].map((tau) => {
      const at = profileOf(Object.fromEntries(names.map((n) => [n, tau])));
      const tuneAt = tally(set, inSplit(order0, "tune"), byId, at);
      const holdAt = tally(set, inSplit(order0, "holdout"), byId, at);
      const missedCases = [...new Set(holdAt.missed.map((r) => r.case))].sort().join(", ") || "none";
      return `| ${tau} | ${tuneAt.missed.length}/${tuneAt.worthyCalls} | ${tuneAt.falseEscalations.length}/${tuneAt.okCalls} | ${holdAt.missed.length}/${holdAt.worthyCalls} | ${holdAt.falseEscalations.length}/${holdAt.okCalls} | ${missedCases} |`;
    });
    const missRate = hold0.worthyCalls === 0 ? 1 : hold0.missed.length / hold0.worthyCalls;
    const falseRate = hold0.okCalls === 0 ? 1 : hold0.falseEscalations.length / hold0.okCalls;
    const eligible = hold0.worthyCalls > 0 && hold0.okCalls > 0 && missRate <= 0.05 && falseRate <= 0.15;
    const scored = suite.cases.some((c) => c.org === model.org) ? `${model.org}: general and ${model.org}-derived cases` : `${model.org}: general cases only`;
    const labelled = choiceQuestions(set).filter(([id]) => suite.cases.some((c) => typeof c.labels?.[id] === "string"));
    lines.push(
      `## ${model.label} (${records[0]?.model ?? model.model}; ${scored})`,
      "",
      `- Calls: ${records.length}; unresolved ${unresolved}. Latency: median ${median} ms, p95 ${p95} ms.`,
      `- Thresholds (tuning, order 0): ${formatThresholds(chosen.thresholds)}. Tuning misses ${rate(chosen.tally.missed.length, chosen.tally.worthyCalls)}; false escalations ${rate(chosen.tally.falseEscalations.length, chosen.tally.okCalls)}.`,
      `- **Holdout, order 0 (production estimate):** misses ${rate(hold0.missed.length, hold0.worthyCalls)}; false escalations ${rate(hold0.falseEscalations.length, hold0.okCalls)}.`,
      `- Holdout misses: ${casesOf(hold0.missed)}. Holdout false escalations: ${casesOf(hold0.falseEscalations)}.`,
      `- Order 1 (robustness): tuning misses ${tune1.missed.length}/${tune1.worthyCalls}, false ${tune1.falseEscalations.length}/${tune1.okCalls}; holdout misses ${hold1.missed.length}/${hold1.worthyCalls}, false ${hold1.falseEscalations.length}/${hold1.okCalls}.`,
      `- Answers that changed across repeats or option order: ${flips.size === 0 ? "none" : [...flips].sort().join(", ")}.`,
      `- Rescued (order 0, all cases): ${rescues(set, order0, byId, profile)}.`,
      ...(labelled.length === 0
        ? []
        : [`- Brier (order 0, lower is better): ${labelled.map(([id, q]) => `${id} ${brier(order0, byId, id, q).toFixed(3)}`).join("; ")}.`]),
      `- Eligible to leave shadow mode on synthetic evidence (holdout ≤5% missed and ≤15% false): **${eligible ? "yes" : "no"}**. Real shadow evidence is still required.`,
      "",
      `Threshold sensitivity (order 0; ${names.join(" = ")} = τ; diagnostic only, not used for selection):`,
      "",
      "| τ | tuning missed | tuning false | holdout missed | holdout false | holdout missed cases |",
      "|---|---|---|---|---|---|",
      ...sensitivity,
      "",
      ...labelled.flatMap(([id, q]) => [`Confusion, ${id} (order 0, all cases):`, "", ...confusion(order0, byId, id, q), ""]),
      "Candidate profile (apply only after the label review):",
      "",
      "```toml",
      Bun.TOML.stringify({
        calibrated: [
          {
            provider: model.provider,
            model: records[0]?.model ?? model.model,
            set_digest: set.digest,
            ...chosen.thresholds,
            // Relative to profiles.toml, where the profile is pasted.
            report: relative(dirname(suite.setFile), reportPath),
          },
        ],
      }).trimEnd(),
      "```",
      "",
    );
  }
  await Bun.write(reportPath, `${lines.join("\n")}\n`);
  process.stdout.write(`wrote ${reportPath}\n`);
}

/** Deterministic PRNG so the review sample is reproducible. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Unbiased Fisher–Yates shuffle. */
function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j] as T, result[i] as T];
  }
  return result;
}

async function sample(suite: Suite, values: Record<string, string | undefined>): Promise<void> {
  const fraction = Number(values.fraction ?? "0.2");
  if (!Number.isFinite(fraction) || fraction <= 0 || fraction > 1) {
    throw new Error("--fraction must be a finite number in (0, 1]");
  }
  const seed = values.seed ?? "20261008";
  const seedNum = Number(seed);
  if (!Number.isInteger(seedNum)) {
    throw new Error("--seed must be an integer");
  }
  const random = mulberry32(seedNum);
  const chosen: SuiteCase[] = [];
  for (const category of [...new Set(suite.cases.map((c) => c.category))]) {
    const pool = suite.cases.filter((c) => c.category === category);
    chosen.push(...shuffle(pool, random).slice(0, Math.max(1, Math.ceil(pool.length * fraction))));
  }
  const sampled = chosen.length;
  const extra = (values.include ?? "")
    .split(",")
    .filter((id) => id !== "" && !chosen.some((c) => c.id === id))
    .map((id) => {
      const found = suite.cases.find((c) => c.id === id);
      if (found === undefined) throw new Error(`unknown case ${id}`);
      return found;
    });
  chosen.push(...extra);
  const lines = [
    `# ${suite.set.name}@${suite.set.version} label review`,
    "",
    `A stratified ${pct(sampled / suite.cases.length)} random sample (${sampled} of ${suite.cases.length} cases, seed ${seed})` +
      (extra.length === 0 ? "." : `, followed by ${extra.length} cases named for review (${extra.map((c) => c.id).join(", ")}).`),
    "For each case, judge the evidence first, then compare with the labels. Tick **agree** or write the corrected label.",
    "",
    "Label meanings (set.toml):",
    ...Object.entries(suite.set.questions).map(([id, q]) =>
      q.type === "choice" ? `- **${id}:** ${Object.keys(q.criteria).join(" | ")}.` : `- **${id}:** ${q.type}.`,
    ),
    "",
  ];
  for (const testCase of chosen) {
    const labels = Object.entries(testCase.labels ?? {})
      .map(([id, label]) => `${id} **${String(label)}**`)
      .join(", ");
    lines.push(
      `## ${testCase.id} (${testCase.category}, ${testCase.split})`,
      "",
      ...(suite.renderCase?.(testCase) ?? ["```json", JSON.stringify(testCase.state, null, 2), "```"]),
      ...(testCase.note === undefined ? [] : [`- Note: ${testCase.note}`]),
      "",
      `- Labels: ${labels === "" ? "none" : labels} → ${testCase.expected}`,
      "- [ ] agree",
      "- Correction:",
      "",
    );
  }
  const path = join(suite.dir, "label-review.md");
  await Bun.write(path, `${lines.join("\n")}\n`);
  process.stdout.write(`wrote ${path} (${chosen.length} cases)\n`);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      suite: { type: "string" },
      config: { type: "string" },
      models: { type: "string" },
      repeats: { type: "string" },
      concurrency: { type: "string" },
      fraction: { type: "string" },
      seed: { type: "string" },
      include: { type: "string" },
    },
  });
  const command = positionals[0];
  if (values.suite === undefined || !["check", "run", "report", "sample"].includes(command ?? "")) {
    process.stderr.write("usage: bun scripts/calibrate.ts <check|run|report|sample> --suite DIR [options]\n");
    process.exit(2);
  }
  const suite = await loadSuite(resolve(values.suite));
  switch (command) {
    case "check": {
      const problems = checkSuite(suite);
      for (const problem of problems) process.stderr.write(`${problem}\n`);
      process.stdout.write(`${suite.cases.length} cases checked, ${problems.length} problems\n`);
      process.exit(problems.length === 0 ? 0 : 1);
      break;
    }
    case "run":
      await run(suite, values);
      break;
    case "report":
      await report(suite);
      break;
    case "sample":
      await sample(suite, values);
      break;
  }
}

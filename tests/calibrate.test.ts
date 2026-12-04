import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { normalizeAnswers } from "../src/answers.ts";
import type { Answer, ProviderAnswer } from "../src/types.ts";
import { checkSuite, chooseThresholds, currentRecords, grid, tally, thresholdNames, type CallRecord } from "../scripts/calibrate.ts";
import { caseHash, loadSuite, servesCase } from "../scripts/suite.ts";

const suite = await loadSuite(fileURLToPath(new URL("./fixtures/claim-check-suite/", import.meta.url)));
const byId = new Map(suite.cases.map((c) => [c.id, c]));

function answers(choice: string, agreeProbability: number): Record<string, Answer> {
  const rest = (1 - agreeProbability) / 2;
  const raw: Record<string, ProviderAnswer> = {
    agreement: {
      type: "choice",
      choice,
      probabilities: choice === "agrees" ? { agrees: agreeProbability, conflicts: rest, insufficient_evidence: rest } : { agrees: 0.05, conflicts: 0.9, insufficient_evidence: 0.05 },
      confidence: null,
    },
    overclaims: { type: "noul", probability: 0.05 },
  };
  return normalizeAnswers(suite.set.questions, raw, 0.011);
}

function record(id: string, a: Record<string, Answer> | undefined, repeat = 0): CallRecord {
  const testCase = byId.get(id);
  if (testCase === undefined) throw new Error(id);
  return { case: id, case_sha256: caseHash(testCase), repeat, perm: 0, set_digest: suite.set.digest, model: "m", ms: 1, ...(a === undefined ? {} : { answers: a }) };
}

describe("suites", () => {
  test("load with the set, cases, and models", () => {
    expect(suite.set.name).toBe("claim-check");
    expect(suite.cases.map((c) => c.id)).toEqual(["ok1", "bad1", "other-org"]);
    expect(servesCase("acme", byId.get("other-org") as never)).toBe(false);
    expect(servesCase("other", byId.get("other-org") as never)).toBe(true);
  });

  test("check passes consistent labels and reports contradictions and invalid state", () => {
    expect(checkSuite(suite)).toEqual([]);
    const broken = {
      ...suite,
      cases: [
        { ...(byId.get("ok1") as never as object), expected: "escalate" },
        { ...(byId.get("bad1") as never as object), state: { request: "x" } },
      ],
    } as unknown as typeof suite;
    const problems = checkSuite(broken);
    expect(problems[0]).toContain("labels imply proceed but expected is escalate");
    expect(problems[1]).toContain("is required");
  });
});

describe("thresholds", () => {
  test("come from the provisional profile, and the grid starts at the cautious end", () => {
    expect(thresholdNames(suite.set)).toEqual(["tau_conf", "tau_overclaim"]);
    const settings = grid(["a"]);
    expect(settings[0]).toEqual({ a: 0.95 });
    expect(settings.at(-1)).toEqual({ a: 0 });
    expect(grid(["a", "b"])).toHaveLength(96 * 96);
  });

  test("keep only current records and count misses and false escalations", () => {
    const stale = { ...record("ok1", answers("agrees", 0.6)), set_digest: "old" };
    const records = currentRecords(suite, [stale, record("ok1", answers("agrees", 0.6)), record("bad1", answers("conflicts", 0)), record("bad1", undefined, 1)]);
    expect(records).toHaveLength(3);
    const strict = tally(suite.set, records, byId, { id: "x", calibrated: false, thresholds: { tau_conf: 0.9, tau_overclaim: 0.9 } });
    expect([strict.missed.length, strict.falseEscalations.length, strict.unresolved]).toEqual([0, 1, 1]);
  });

  test("choose the most cautious setting with no misses and fewest false escalations", () => {
    const records = [record("ok1", answers("agrees", 0.71)), record("bad1", answers("conflicts", 0))];
    const chosen = chooseThresholds(suite.set, records, byId);
    // agrees at 0.71 has derived confidence 0.565, so 0.56 is the highest tau_conf that does not escalate it.
    expect(chosen.thresholds.tau_conf).toBe(0.56);
    expect(chosen.thresholds.tau_overclaim).toBe(0.95);
    expect(chosen.tally.falseEscalations).toHaveLength(0);
  });
});

import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { normalizeAnswers } from "../src/answers.ts";
import type { FeedbackEntry, LogEntry } from "../src/log.ts";
import { loadSetFile } from "../src/sets.ts";
import type { ProviderAnswer } from "../src/types.ts";
import { profileOf } from "../scripts/calibrate.ts";
import { labelCalls, realTally } from "../scripts/retune.ts";

const set = await loadSetFile(fileURLToPath(new URL("./fixtures/claim-check/set.toml", import.meta.url)));

function answers(agreementConfidence: number) {
  const p = (1 + 2 * agreementConfidence) / 3;
  const raw: Record<string, ProviderAnswer> = {
    agreement: { type: "choice", choice: "agrees", probabilities: { agrees: p, conflicts: (1 - p) / 2, insufficient_evidence: (1 - p) / 2 }, confidence: null },
    overclaims: { type: "noul", probability: 0.05 },
  };
  return normalizeAnswers(set.questions, raw, 0.02);
}

function entry(id: string, agreementConfidence: number, outcome: LogEntry["outcome"] = "proceed"): LogEntry {
  return {
    ts: "2026-10-09T12:00:00.000Z",
    decision_id: id,
    role: "primary",
    org: "acme",
    set: { name: set.name, version: set.version, digest: set.digest },
    provider: "clef",
    model: "clef",
    outcome,
    shadow: true,
    answers: outcome === "unresolved" ? {} : answers(agreementConfidence),
    timing_ms: 400,
    error_category: null,
    outcome_unknown: false,
    request_sha256: "r".repeat(64),
    bindings: [],
  };
}

function verdict(id: string, expected: FeedbackEntry["expected"], ts = "2026-10-09T13:00:00.000Z"): FeedbackEntry {
  return { ts, org: "acme", decision_id: id, expected };
}

const profile = (tauConf: number) => profileOf({ tau_conf: tauConf, tau_overclaim: 0.5 });

describe("labelCalls", () => {
  test("uses the latest feedback per decision ID, labels shadows with their primary, and counts gaps", () => {
    const entries = [entry("a", 0.9), { ...entry("a", 0.9), role: "shadow" as const }, entry("b", 0.9), entry("c", 0.9, "unresolved")];
    const feedback = [verdict("a", "escalate", "2026-10-09T13:00:00.000Z"), verdict("a", "proceed", "2026-10-09T14:00:00.000Z"), verdict("c", "escalate")];
    const { labelled, unlabelled, unresolved } = labelCalls(entries, feedback);
    expect(labelled.map((c) => [c.decisionId, c.entry.role, c.worthy])).toEqual([
      ["a", "primary", false],
      ["a", "shadow", false],
    ]);
    expect(unlabelled).toBe(1);
    expect(unresolved).toBe(1);
  });
});

describe("realTally", () => {
  test("counts false escalations caused by a confidence threshold", () => {
    const { labelled } = labelCalls([entry("a", 0.3), entry("b", 0.8)], [verdict("a", "proceed"), verdict("b", "proceed")]);
    expect(realTally(set, labelled, profile(0.5))).toEqual({ missed: 0, falseEscalations: 1, worthy: 0, ok: 2 });
    expect(realTally(set, labelled, profile(0.2))).toEqual({ missed: 0, falseEscalations: 0, worthy: 0, ok: 2 });
  });

  test("counts a call that proceeded but should have escalated as a miss", () => {
    const { labelled } = labelCalls([entry("a", 0.9)], [verdict("a", "escalate")]);
    expect(realTally(set, labelled, profile(0.5))).toEqual({ missed: 1, falseEscalations: 0, worthy: 1, ok: 0 });
  });
});

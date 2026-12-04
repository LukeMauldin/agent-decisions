import { expect, test } from "bun:test";
import { compareWorkflows } from "../src/compare.ts";
const fixture = {
  schema_version: 2,
  positive_threshold: 0.5,
  referral: { min: 0.2, max: 0.8 },
  costs: { judges: { A: 0.001, B: 0.001 }, reviewer: 0.01 },
  cases: [
    [0, 0.01, 0.01, 0],
    [0, 0.1, 0.99, 0],
    [0, 0.2, 0.2, 0],
    [0, 0.55, 0.1, 0],
    [1, 0.45, 0.02, 1],
    [1, 0.8, 0.8, 1],
    [1, 0.9, 0.9, 0],
    [1, 0.99, 0.99, 1],
  ].map(([label, A, B, reviewer], i) => ({
    id: String(i + 1),
    cohort: "challenge",
    label,
    scores: { A, B },
    reviewer,
    latency_ms: { judges: { A: 5, B: 5 }, reviewer: 20 },
  })),
};
test("whole workflow accounting includes both standalone baselines and exact inclusive-band results", () => {
  const report = compareWorkflows(fixture).cohorts.challenge!;
  expect(report.reviewer_alone).toMatchObject({ accuracy: 7 / 8, fp: 0, fn: 1, estimated_cost_usd: 0.08 });
  expect(report.judges.A!.standalone).toMatchObject({ accuracy: 0.75, fp: 1, fn: 1, estimated_cost_usd: 0.008 });
  expect(report.judges.A!.cascade).toMatchObject({
    accuracy: 1,
    referrals: 4,
    referred_ids: ["3", "4", "5", "6"],
    corrected_errors: 2,
    introduced_errors: 0,
    total_errors: 0,
    estimated_cost_usd: 0.048,
    mean_latency_ms: 15,
  });
  expect(report.judges.B!.cascade).toMatchObject({
    accuracy: 0.75,
    referrals: 2,
    corrected_errors: 0,
    errors_outside_band: 2,
    total_errors: 2,
    estimated_cost_usd: 0.028,
  });
});
test("unknown reviews leave total errors unknown; correct first-stage answers can be spoiled", () => {
  const changed = structuredClone(fixture);
  const raw = changed as { cases: { reviewer: number | null; latency_ms?: unknown }[] };
  raw.cases[2]!.reviewer = null;
  raw.cases[5]!.reviewer = 0;
  delete raw.cases[2]!.latency_ms;
  const r = compareWorkflows(changed).cohorts.challenge!.judges.A!.cascade;
  expect(r).toMatchObject({
    accuracy: null,
    total_errors: null,
    known_errors: 1,
    error_bounds: { min: 1, max: 2 },
    introduced_errors: 1,
    corrected_errors: 2,
    unknown_reviews: 1,
    mean_latency_ms: null,
  });
});
test("cohorts remain separate and incomplete/invalid packets are rejected", () => {
  const x = structuredClone(fixture);
  x.cases[0]!.cohort = "representative";
  expect(Object.keys(compareWorkflows(x).cohorts).sort()).toEqual(["challenge", "representative"]);
  expect(() => compareWorkflows({ ...fixture, referral: { min: 0.9, max: 0.1 } })).toThrow("exceeds");
  expect(() => compareWorkflows({ ...fixture, cases: [fixture.cases[0], fixture.cases[0]] })).toThrow("unique");
  expect(() => compareWorkflows({ ...fixture, costs: { judges: { A: -1 }, reviewer: 0.01 } })).toThrow("finite");
  expect(() => compareWorkflows({ ...fixture, cases: [{ ...fixture.cases[0], scores: { A: 0.2 } }] })).toThrow(
    "exactly",
  );
});

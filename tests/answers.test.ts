import { describe, expect, test } from "bun:test";
import { normalizeAnswers } from "../src/answers.ts";
import { DecideError } from "../src/errors.ts";
import type { ProviderAnswer, Questions } from "../src/types.ts";

const questions: Questions = {
  route: { type: "choice", instructions: "x", criteria: { billing: "b", other: "o" } },
  urgent: { type: "noul", instructions: "x" },
  severity: { type: "score", instructions: "x", criteria: ["low", "medium", "high"] },
};

const good: Record<string, ProviderAnswer> = {
  route: { type: "choice", choice: "billing", probabilities: { billing: 0.9, other: 0.1 }, confidence: 0.8 },
  urgent: { type: "noul", probability: 0.2 },
  severity: { type: "score", score: 1.2, probabilities: { "0": 0.1, "1": 0.6, "2": 0.3 }, confidence: null },
};

function category(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof DecideError) return error.category;
    throw error;
  }
  throw new Error("expected a DecideError");
}

describe("normalizeAnswers", () => {
  test("adds derived confidence and keeps native confidence separately", () => {
    const answers = normalizeAnswers(questions, good, 0.011);
    const route = answers.route;
    expect(route?.type).toBe("choice");
    if (route?.type === "choice") {
      expect(route.confidence_native).toBe(0.8);
      expect(route.confidence_derived).toBeCloseTo(0.8, 10);
    }
    const urgent = answers.urgent;
    if (urgent?.type === "noul") {
      expect(urgent.probabilities).toEqual({ true: 0.2, false: 0.8 });
      expect(urgent.confidence_derived).toBeCloseTo(0.6, 10);
    }
    const severity = answers.severity;
    if (severity?.type === "score") {
      expect(severity.level).toBe(1);
      expect(severity.legend).toEqual({ "0": "low", "1": "medium", "2": "high" });
    }
  });

  test("accepts rounding within tolerance and rejects it beyond", () => {
    const rounded = { ...good, route: { ...good.route, probabilities: { billing: 0.9, other: 0.09 } } } as Record<
      string,
      ProviderAnswer
    >;
    expect(() => normalizeAnswers(questions, rounded, 0.011)).not.toThrow();
    expect(category(() => normalizeAnswers(questions, rounded, 0.001))).toBe("invalid_response");
  });

  test("rejects missing, extra, and mistyped answers", () => {
    const { urgent: _omitted, ...missing } = good;
    expect(category(() => normalizeAnswers(questions, missing, 0.011))).toBe("invalid_response");
    expect(
      category(() => normalizeAnswers(questions, { ...good, extra: { type: "noul", probability: 0.5 } }, 0.011)),
    ).toBe("invalid_response");
    expect(
      category(() => normalizeAnswers(questions, { ...good, urgent: good.route as ProviderAnswer }, 0.011)),
    ).toBe("invalid_response");
  });

  test("rejects a choice outside the options and mismatched keys", () => {
    const outside = { ...good, route: { ...good.route, choice: "sales" } } as Record<string, ProviderAnswer>;
    expect(category(() => normalizeAnswers(questions, outside, 0.011))).toBe("invalid_response");
    const keys = {
      ...good,
      route: { ...good.route, probabilities: { billing: 0.9, sales: 0.1 } },
    } as Record<string, ProviderAnswer>;
    expect(category(() => normalizeAnswers(questions, keys, 0.011))).toBe("invalid_response");
  });

  test("rejects out-of-range probabilities and scores", () => {
    const badNoul = { ...good, urgent: { type: "noul", probability: 1.2 } } as Record<string, ProviderAnswer>;
    expect(category(() => normalizeAnswers(questions, badNoul, 0.011))).toBe("invalid_response");
    const nanNoul = { ...good, urgent: { type: "noul", probability: Number.NaN } } as Record<string, ProviderAnswer>;
    expect(category(() => normalizeAnswers(questions, nanNoul, 0.011))).toBe("invalid_response");
    const badScore = { ...good, severity: { ...good.severity, score: 2.5 } } as Record<string, ProviderAnswer>;
    expect(category(() => normalizeAnswers(questions, badScore, 0.011))).toBe("invalid_response");
  });
});

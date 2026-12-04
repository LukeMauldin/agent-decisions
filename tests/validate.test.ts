import { describe, expect, test } from "bun:test";
import { DecideError } from "../src/errors.ts";
import type { NativeRequest } from "../src/types.ts";
import { estimateTokens, validateForProvider, validateRequest, validateSetBody } from "../src/validate.ts";

const valid = {
  state: { ticket: "Refund my last invoice" },
  questions: {
    route: {
      type: "choice",
      instructions: "Which team owns state.ticket?",
      criteria: { billing: "Payments and refunds", other: "Anything else" },
    },
    urgent: { type: "noul", instructions: "Is state.ticket urgent?" },
    severity: { type: "score", instructions: "How severe is state.ticket?", criteria: ["low", "medium", "high"] },
  },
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

describe("validateRequest", () => {
  test("accepts all three question types", () => {
    const request = validateRequest(valid);
    expect(request.kind).toBe("native");
    if (request.kind === "native") {
      expect(Object.keys(request.questions)).toEqual(["route", "urgent", "severity"]);
    }
  });

  test("accepts string and array state", () => {
    expect(validateRequest({ ...valid, state: "text" }).kind).toBe("native");
    expect(validateRequest({ ...valid, state: [1, 2] }).kind).toBe("native");
  });

  test("rejects scalar and missing state", () => {
    expect(category(() => validateRequest({ ...valid, state: 3 }))).toBe("invalid_input");
    expect(category(() => validateRequest({ questions: valid.questions }))).toBe("invalid_input");
  });

  test("rejects unknown fields at every level", () => {
    expect(category(() => validateRequest({ ...valid, extra: true }))).toBe("invalid_input");
    expect(
      category(() =>
        validateRequest({
          ...valid,
          questions: { q: { type: "noul", instructions: "x", weight: 2 } },
        }),
      ),
    ).toBe("invalid_input");
  });

  test("rejects integer-like choice options", () => {
    const questions = { q: { type: "choice", instructions: "x", criteria: { "1": "one", "2": "two" } } };
    expect(category(() => validateRequest({ state: "s", questions }))).toBe("invalid_input");
  });

  test("rejects invalid question IDs", () => {
    const questions = { "has space": { type: "noul", instructions: "x" } };
    expect(category(() => validateRequest({ state: "s", questions }))).toBe("invalid_input");
  });

  test("rejects duplicate score levels and single-option choices", () => {
    const dupLevels = { q: { type: "score", instructions: "x", criteria: ["a", "a"] } };
    const oneOption = { q: { type: "choice", instructions: "x", criteria: { a: "only" } } };
    expect(category(() => validateRequest({ state: "s", questions: dupLevels }))).toBe("invalid_input");
    expect(category(() => validateRequest({ state: "s", questions: oneOption }))).toBe("invalid_input");
  });

  test("rejects an empty questions object", () => {
    expect(category(() => validateRequest({ state: "s", questions: {} }))).toBe("invalid_input");
  });

  test("rejects the removed set reference form", () => {
    expect(category(() => validateRequest({ set: "claim-check@1", state: {} }))).toBe("invalid_input");
  });

  test("accepts only state in a body for --set-file", () => {
    expect(validateSetBody({ state: { a: "b" } })).toEqual({ a: "b" });
    expect(category(() => validateSetBody({ state: {}, questions: {} }))).toBe("invalid_input");
    expect(category(() => validateSetBody([]))).toBe("invalid_input");
  });
});

describe("validateForProvider", () => {
  const request = validateRequest(valid) as NativeRequest;

  test("enforces documented limits only", () => {
    expect(() => validateForProvider(request, "p", { truncatesInput: false, probabilityTolerance: 0 })).not.toThrow();
    expect(
      category(() => validateForProvider(request, "p", { maxQuestions: 2, truncatesInput: false, probabilityTolerance: 0 })),
    ).toBe("invalid_input");
    expect(
      category(() =>
        validateForProvider(request, "p", { maxScoreLevels: 2, truncatesInput: false, probabilityTolerance: 0 }),
      ),
    ).toBe("invalid_input");
  });

  test("refuses input a truncating provider could shorten", () => {
    const big = validateRequest({ ...valid, state: "x".repeat(3000) }) as NativeRequest;
    const limits = { contextTokens: 1000, truncatesInput: true, probabilityTolerance: 0 };
    expect(estimateTokens(big)).toBeGreaterThan(750);
    expect(category(() => validateForProvider(big, "clef", limits))).toBe("capacity");
    // The same request is allowed when the provider does not truncate.
    expect(() => validateForProvider(big, "jev", { ...limits, truncatesInput: false })).not.toThrow();
  });

  test("rejects empty string state when rejectsEmptyState is set", () => {
    const empty = validateRequest({ ...valid, state: "" }) as NativeRequest;
    expect(
      category(() => validateForProvider(empty, "gemini", { rejectsEmptyState: true, truncatesInput: false, probabilityTolerance: 0.015 })),
    ).toBe("invalid_input");
  });
});

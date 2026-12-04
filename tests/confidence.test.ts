import { describe, expect, test } from "bun:test";
import { choiceConfidence, modeIndex, noulConfidence, scoreConfidence } from "../src/confidence.ts";

describe("choiceConfidence", () => {
  test("is 0 for an even split and 1 for a certain answer", () => {
    expect(choiceConfidence([0.25, 0.25, 0.25, 0.25])).toBeCloseTo(0, 10);
    expect(choiceConfidence([0, 1, 0])).toBe(1);
  });

  test("uses only the top probability", () => {
    expect(choiceConfidence([0.7, 0.2, 0.1])).toBeCloseTo(0.55, 10);
    expect(choiceConfidence([0.7, 0.15, 0.15])).toBeCloseTo(0.55, 10);
  });

  test("rejects fewer than two options", () => {
    expect(() => choiceConfidence([1])).toThrow(RangeError);
  });
});

describe("scoreConfidence", () => {
  // Worked examples from https://docs.typesafe.ai/confidence.
  test("weights probability by distance from the most likely level", () => {
    expect(scoreConfidence([0, 0.5, 0.5])).toBeCloseTo(0.25, 10);
    expect(scoreConfidence([0.5, 0, 0.5])).toBeCloseTo(0, 10);
  });

  test("is 1 when all probability is on one level", () => {
    expect(scoreConfidence([0, 0, 1, 0])).toBe(1);
  });

  test("is floored at 0 for spreads wider than uniform", () => {
    expect(scoreConfidence([0.5, 0, 0, 0, 0.5])).toBe(0);
  });

  test("takes the first maximum as the mode", () => {
    expect(modeIndex([0.4, 0.4, 0.2])).toBe(0);
  });
});

describe("noulConfidence", () => {
  test("is |2p − 1|", () => {
    expect(noulConfidence(0.5)).toBe(0);
    expect(noulConfidence(0.9)).toBeCloseTo(0.8, 10);
    expect(noulConfidence(0.1)).toBeCloseTo(0.8, 10);
  });
});

import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { normalizeAnswers } from "../src/answers.ts";
import { DecideError } from "../src/errors.ts";
import {
  buildSet,
  escalationsFor,
  profileFor,
  validateSetState,
  type QuestionSet,
} from "../src/sets.ts";
import { loadSetFile, profilesPathFor } from "../src/set-file.ts";
import type { ProviderAnswer } from "../src/types.ts";
import rawProfiles from "./fixtures/claim-check/profiles.toml";
import rawSet from "./fixtures/claim-check/set.toml";

export const SET_FILE = join(import.meta.dir, "fixtures/claim-check/set.toml");
const set = await loadSetFile(SET_FILE);

export const claimState = {
  request: "Summarise the incident report",
  mode: "draft",
  evidence: {
    source: "The outage lasted 40 minutes and affected the EU region.",
    summary: "A 40-minute outage affected the EU region.",
  },
};

function answers(overrides: Partial<Record<string, ProviderAnswer>> = {}) {
  const raw: Record<string, ProviderAnswer> = {
    agreement: {
      type: "choice",
      choice: "agrees",
      probabilities: { agrees: 0.95, conflicts: 0.03, insufficient_evidence: 0.02 },
      confidence: null,
    },
    overclaims: { type: "noul", probability: 0.1 },
    ...overrides,
  } as Record<string, ProviderAnswer>;
  return normalizeAnswers(set.questions, raw, 0.011);
}

function invalid(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof DecideError && error.category === "invalid_input") return error.message;
    throw error;
  }
  throw new Error("expected invalid input");
}

async function invalidAsync(fn: () => Promise<unknown>): Promise<string> {
  try {
    await fn();
  } catch (error) {
    if (error instanceof DecideError && error.category === "invalid_input") return error.message;
    throw error;
  }
  throw new Error("expected invalid input");
}

describe("loadSetFile", () => {
  test("loads the set and the profiles beside it", () => {
    expect(set.name).toBe("claim-check");
    expect(Object.keys(set.questions)).toEqual(["agreement", "overclaims"]);
    expect(set.rules).toHaveLength(3);
    expect(set.failurePolicy).toBe("escalate");
    expect(set.provisional.thresholds).toEqual({ tau_conf: 0.5, tau_overclaim: 0.5 });
    expect(set.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(profilesPathFor("/a/b/set.toml")).toBe("/a/b/profiles.toml");
  });

  test("reports unreadable files, bad TOML, and bad definitions as invalid input with the path", async () => {
    const files: Record<string, string> = { "/s/set.toml": "name = ", "/s/profiles.toml": "[provisional]\n" };
    const read = async (path: string) => {
      const text = files[path];
      if (text === undefined) throw new Error("ENOENT");
      return text;
    };
    expect(await invalidAsync(() => loadSetFile("/missing/set.toml", read))).toContain("cannot read /missing/set.toml");
    expect(await invalidAsync(() => loadSetFile("/s/set.toml", read))).toContain("not valid TOML");
    files["/s/set.toml"] = 'name = "x"\nversion = 1\n';
    expect(await invalidAsync(() => loadSetFile("/s/set.toml", read))).toMatch(/^\/s\/set\.toml: set definition: /);
  });

  test("rejects the removed preprocess key", () => {
    expect(invalid(() => buildSet({ ...(rawSet as Record<string, unknown>), preprocess: [] }, rawProfiles))).toContain(
      "preprocess is not supported",
    );
  });

  test("keeps instructions free of leading whitespace", () => {
    for (const question of Object.values(set.questions)) {
      expect(question.instructions).toBe(question.instructions.trim());
    }
  });

  test("has a digest that ignores profiles but tracks set content", () => {
    const withCalibration = {
      ...(rawProfiles as Record<string, unknown>),
      calibrated: [{ provider: "jev", model: "jev-1.13.0", set_digest: "x".repeat(64), tau_conf: 0.4, tau_overclaim: 0.6 }],
    };
    expect(buildSet(rawSet, withCalibration).digest).toBe(set.digest);
    const changed = { ...(rawSet as Record<string, unknown>), description: "changed" };
    expect(buildSet(changed, rawProfiles).digest).not.toBe(set.digest);
  });

  test("rejects rules that reference unknown questions, options, thresholds, or the wrong question type", () => {
    const base = rawSet as Record<string, unknown>;
    const rule = (r: Record<string, unknown>) => ({ ...base, escalate_when: [r] });
    expect(invalid(() => buildSet(rule({ rule: "choice_in", question: "nope", options: ["x"], reason: "r" }), rawProfiles))).toContain(
      "not a question",
    );
    expect(
      invalid(() => buildSet(rule({ rule: "choice_in", question: "agreement", options: ["maybe"], reason: "r" }), rawProfiles)),
    ).toContain("not an option");
    expect(
      invalid(() => buildSet(rule({ rule: "confidence_below", question: "agreement", threshold: "tau_x", reason: "r" }), rawProfiles)),
    ).toContain("lacks threshold tau_x");
    expect(
      invalid(() => buildSet(rule({ rule: "probability_at_least", question: "agreement", threshold: "tau_conf", reason: "r" }), rawProfiles)),
    ).toContain("needs a noul question");
  });
});

describe("profileFor", () => {
  function withProfile(digest: string): QuestionSet {
    return buildSet(rawSet, {
      ...(rawProfiles as Record<string, unknown>),
      calibrated: [{ provider: "jev", model: "jev-1.13.0", set_digest: digest, tau_conf: 0.4, tau_overclaim: 0.6 }],
    });
  }

  test("uses a calibrated profile only for the same digest, provider, and model", () => {
    const calibrated = withProfile(set.digest);
    expect(profileFor(calibrated, "jev", "jev-1.13.0").calibrated).toBe(true);
    expect(profileFor(calibrated, "clef", "clef").id).toBe("provisional");
    expect(profileFor(withProfile("0".repeat(64)), "jev", "jev-1.13.0").id).toBe("provisional");
  });
});

describe("validateSetState", () => {
  test("accepts a complete state and allows optional fields to be absent", () => {
    expect(() => validateSetState(set, claimState)).not.toThrow();
    expect(() => validateSetState(set, { ...claimState, notes: ["from the postmortem"] })).not.toThrow();
  });

  test("rejects missing, empty, unknown, and out-of-range fields", () => {
    const { summary: _omitted, ...evidence } = claimState.evidence;
    expect(invalid(() => validateSetState(set, { ...claimState, evidence }))).toContain("state.evidence.summary is required");
    expect(invalid(() => validateSetState(set, { ...claimState, request: "  " }))).toContain("non-empty");
    expect(invalid(() => validateSetState(set, { ...claimState, mode: "published" }))).toContain("one of draft, final");
    expect(invalid(() => validateSetState(set, { ...claimState, approved: true }))).toContain("not a field");
    expect(invalid(() => validateSetState(set, { ...claimState, evidence: { ...claimState.evidence, rows: 1 } }))).toContain(
      "not a field",
    );
    expect(invalid(() => validateSetState(set, { ...claimState, notes: [] }))).toContain("non-empty array");
    expect(invalid(() => validateSetState(set, "text"))).toContain("needs state to be an object");
  });
});

describe("escalationsFor", () => {
  const profile = set.provisional;

  test("proceeds when every answer is safe and confident", () => {
    expect(escalationsFor(set, answers(), profile)).toEqual([]);
  });

  test("escalates on a listed choice", () => {
    const conflict = answers({
      agreement: { type: "choice", choice: "conflicts", probabilities: { agrees: 0.1, conflicts: 0.85, insufficient_evidence: 0.05 }, confidence: null },
    });
    expect(escalationsFor(set, conflict, profile).map((e) => e.question)).toEqual(["agreement"]);
  });

  test("escalates on low confidence and on a probability at or above its threshold", () => {
    const uncertain = answers({
      agreement: { type: "choice", choice: "agrees", probabilities: { agrees: 0.5, conflicts: 0.3, insufficient_evidence: 0.2 }, confidence: null },
      overclaims: { type: "noul", probability: 0.5 },
    });
    const reasons = escalationsFor(set, uncertain, profile).map((e) => e.reason);
    expect(reasons.some((r) => r.startsWith("the agreement judgment is uncertain"))).toBe(true);
    expect(reasons.some((r) => r.startsWith("the summary may overstate the source (probability 0.5 >= 0.5)"))).toBe(true);
  });
});

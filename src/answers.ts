import { choiceConfidence, modeIndex, noulConfidence, scoreConfidence } from "./confidence.ts";
import { DecideError } from "./errors.ts";
import type { Answer, ProviderAnswer, Question, Questions } from "./types.ts";

function badResponse(message: string): DecideError {
  return new DecideError("invalid_response", message);
}

function checkProbability(where: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw badResponse(`${where} must be a finite probability in [0, 1]`);
  }
  return value;
}

/**
 * Check that a distribution covers exactly the expected keys and sums to 1
 * within the provider's tolerance. Returns values in key order.
 */
function checkDistribution(
  where: string,
  distribution: Readonly<Record<string, number>>,
  expectedKeys: readonly string[],
  tolerance: number,
): number[] {
  const actual = Object.keys(distribution);
  const missing = expectedKeys.filter((key) => !Object.hasOwn(distribution, key));
  const extra = actual.filter((key) => !expectedKeys.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    throw badResponse(
      `${where} keys do not match the question (missing: ${missing.join(", ") || "none"}; unexpected: ${extra.join(", ") || "none"})`,
    );
  }
  const values = expectedKeys.map((key) => checkProbability(`${where}.${key}`, distribution[key]));
  const sum = values.reduce((total, value) => total + value, 0);
  if (Math.abs(sum - 1) > tolerance) {
    throw badResponse(`${where} sums to ${sum.toFixed(4)}, outside 1 ± ${tolerance}`);
  }
  return values;
}

function normalizeOne(
  id: string,
  question: Question,
  raw: ProviderAnswer,
  tolerance: number,
): Answer {
  const where = `answers.${id}`;
  if (raw.type !== question.type) {
    throw badResponse(`${where} has type "${raw.type}" but the question is "${question.type}"`);
  }
  switch (question.type) {
    case "noul": {
      if (raw.type !== "noul") throw badResponse(`${where} type mismatch`);
      const probability = checkProbability(`${where}.probability`, raw.probability);
      return {
        type: "noul",
        probability,
        // Round away binary floating-point noise such as 1 - 0.97 = 0.030000000000000027.
        probabilities: { true: probability, false: Number((1 - probability).toFixed(12)) },
        confidence_native: null,
        confidence_derived: noulConfidence(probability),
      };
    }
    case "choice": {
      if (raw.type !== "choice") throw badResponse(`${where} type mismatch`);
      const options = Object.keys(question.criteria);
      if (!options.includes(raw.choice)) {
        // The provider's value is not repeated: it is untrusted and may echo request text.
        throw badResponse(`${where}.choice is not an option of the question`);
      }
      const values = checkDistribution(`${where}.probabilities`, raw.probabilities, options, tolerance);
      return {
        type: "choice",
        choice: raw.choice,
        probabilities: { ...raw.probabilities },
        confidence_native: raw.confidence,
        confidence_derived: choiceConfidence(values),
      };
    }
    case "score": {
      if (raw.type !== "score") throw badResponse(`${where} type mismatch`);
      const levels = question.criteria;
      const keys = levels.map((_, index) => String(index));
      const values = checkDistribution(`${where}.probabilities`, raw.probabilities, keys, tolerance);
      if (!Number.isFinite(raw.score) || raw.score < 0 || raw.score > levels.length - 1) {
        throw badResponse(`${where}.score must lie in [0, ${levels.length - 1}]`);
      }
      const legend: Record<string, string> = {};
      levels.forEach((label, index) => {
        legend[String(index)] = label;
      });
      return {
        type: "score",
        score: raw.score,
        level: modeIndex(values),
        legend,
        probabilities: { ...raw.probabilities },
        confidence_native: raw.confidence,
        confidence_derived: scoreConfidence(values),
      };
    }
  }
}

/**
 * Validate provider answers against the questions asked and add derived
 * confidence. Every question must be answered exactly once.
 */
export function normalizeAnswers(
  questions: Questions,
  answers: Readonly<Record<string, ProviderAnswer>>,
  tolerance: number,
): Record<string, Answer> {
  const asked = Object.keys(questions);
  const unexpected = Object.keys(answers).filter((id) => !asked.includes(id));
  if (unexpected.length > 0) {
    throw badResponse(`provider answered unknown questions: ${unexpected.join(", ")}`);
  }
  const result: Record<string, Answer> = Object.create(null);
  for (const id of asked) {
    const raw = answers[id];
    if (raw === undefined) {
      throw badResponse(`provider returned no answer for questions.${id}`);
    }
    result[id] = normalizeOne(id, questions[id] as Question, raw, tolerance);
  }
  return result;
}

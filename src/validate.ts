import { DecideError } from "./errors.ts";
import type {
  ChoiceQuestion,
  JsonValue,
  NativeRequest,
  NoulQuestion,
  Question,
  Questions,
  Request,
  ScoreQuestion,
  State,
} from "./types.ts";

/** Shared question-ID pattern (providers such as Gemini may enforce stricter bounds). */
const QUESTION_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const INTEGER_LIKE = /^-?\d+$/;

function invalid(message: string): DecideError {
  return new DecideError("invalid_input", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireKeys(
  where: string,
  value: Record<string, unknown>,
  allowed: readonly string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw invalid(`${where}: unknown field "${key}"`);
    }
  }
}

function requireText(where: string, value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalid(`${where} must be a non-empty string`);
  }
  return value;
}

function validateState(value: unknown): State {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value) || isPlainObject(value)) {
    return value as State;
  }
  throw invalid("state must be a string, an object, or an array");
}

function validateNoul(where: string, raw: Record<string, unknown>): NoulQuestion {
  const instructions = requireText(`${where}.instructions`, raw.instructions);
  if (raw.criteria === undefined) {
    return { type: "noul", instructions };
  }
  if (!isPlainObject(raw.criteria)) {
    throw invalid(`${where}.criteria must be an object with "true" and "false"`);
  }
  requireKeys(`${where}.criteria`, raw.criteria, ["true", "false"]);
  return {
    type: "noul",
    instructions,
    criteria: {
      true: requireText(`${where}.criteria.true`, raw.criteria.true),
      false: requireText(`${where}.criteria.false`, raw.criteria.false),
    },
  };
}

function validateChoice(where: string, raw: Record<string, unknown>): ChoiceQuestion {
  const instructions = requireText(`${where}.instructions`, raw.instructions);
  if (!isPlainObject(raw.criteria)) {
    throw invalid(`${where}.criteria must map each option to its description`);
  }
  const entries = Object.entries(raw.criteria);
  if (entries.length < 2) {
    throw invalid(`${where}.criteria needs at least two options`);
  }
  const criteria: Record<string, string> = Object.create(null);
  for (const [option, description] of entries) {
    if (option.trim() === "") {
      throw invalid(`${where}.criteria has an empty option key`);
    }
    if (INTEGER_LIKE.test(option)) {
      // Integer-like keys are reordered by JSON object semantics and are
      // indistinguishable from Score level indexes.
      throw invalid(`${where}.criteria option "${option}" must not be integer-like`);
    }
    criteria[option] = requireText(`${where}.criteria.${option}`, description);
  }
  return { type: "choice", instructions, criteria };
}

function validateScore(where: string, raw: Record<string, unknown>): ScoreQuestion {
  const instructions = requireText(`${where}.instructions`, raw.instructions);
  if (!Array.isArray(raw.criteria) || raw.criteria.length < 2) {
    throw invalid(`${where}.criteria must be an array of at least two ordered levels`);
  }
  const levels = raw.criteria.map((level, index) =>
    requireText(`${where}.criteria[${index}]`, level),
  );
  if (new Set(levels).size !== levels.length) {
    throw invalid(`${where}.criteria levels must be distinct`);
  }
  return { type: "score", instructions, criteria: levels };
}

export function validateQuestions(value: unknown): Questions {
  if (!isPlainObject(value)) {
    throw invalid("questions must be an object keyed by question ID");
  }
  const entries = Object.entries(value);
  if (entries.length === 0) {
    throw invalid("questions must contain at least one question");
  }
  const questions: Record<string, Question> = Object.create(null);
  for (const [id, raw] of entries) {
    const where = `questions.${id}`;
    if (!QUESTION_ID.test(id)) {
      throw invalid(`question ID "${id}" must match ${QUESTION_ID.source}`);
    }
    if (!isPlainObject(raw)) {
      throw invalid(`${where} must be an object`);
    }
    requireKeys(where, raw, ["type", "instructions", "criteria"]);
    switch (raw.type) {
      case "noul":
        questions[id] = validateNoul(where, raw);
        break;
      case "choice":
        questions[id] = validateChoice(where, raw);
        break;
      case "score":
        questions[id] = validateScore(where, raw);
        break;
      default:
        throw invalid(`${where}.type must be "noul", "choice", or "score"`);
    }
  }
  return questions;
}

/** Validate a parsed request body. */
export function validateRequest(value: unknown): Request {
  if (!isPlainObject(value)) {
    throw invalid("request must be a JSON object");
  }
  requireKeys("request", value, ["state", "questions"]);
  return {
    kind: "native",
    state: validateState(value.state),
    questions: validateQuestions(value.questions),
  };
}

/** Validate the body of a request whose questions come from --set-file: only state is allowed. */
export function validateSetBody(value: unknown): State {
  if (!isPlainObject(value)) {
    throw invalid("request must be a JSON object");
  }
  requireKeys("request with --set-file", value, ["state"]);
  return validateState(value.state);
}

/** Parse request text, mapping JSON syntax errors to invalid input. */
export function parseRequestText(text: string): unknown {
  try {
    return JSON.parse(text) as JsonValue;
  } catch (error) {
    throw new DecideError("invalid_input", "request is not valid JSON", { cause: error });
  }
}

/** Limits a provider documents. Absent fields mean "not documented". */
export type ProviderLimits = {
  readonly maxQuestions?: number;
  readonly maxChoiceOptions?: number;
  readonly maxScoreLevels?: number;
  /** Documented context window in tokens. */
  readonly contextTokens?: number;
  /** Stricter question-ID regex source if a provider narrows the shared pattern. */
  readonly questionIdPattern?: string;
  /** True when the provider rejects an empty string state. */
  readonly rejectsEmptyState?: boolean;
  /** The provider documents silently truncating long input. */
  readonly truncatesInput: boolean;
  /** Allowed deviation of a distribution's sum from 1. */
  readonly probabilityTolerance: number;
};

/** Conservative token estimate: UTF-8 bytes divided by three. */
export function estimateTokens(request: NativeRequest): number {
  const body = JSON.stringify({ state: request.state, questions: request.questions });
  return Math.ceil(new TextEncoder().encode(body).byteLength / 3);
}

/** Share of a truncating provider's context a request may use. */
export const TRUNCATION_HEADROOM = 0.75;

/** Enforce only the limits the routed provider documents. */
export function validateForProvider(
  request: NativeRequest,
  provider: string,
  limits: ProviderLimits,
): void {
  if (limits.rejectsEmptyState === true && typeof request.state === "string" && request.state.length === 0) {
    throw invalid(`${provider} input must not be empty`);
  }
  const questions = Object.entries(request.questions);
  if (limits.maxQuestions !== undefined && questions.length > limits.maxQuestions) {
    throw invalid(
      `${provider} accepts at most ${limits.maxQuestions} questions; got ${questions.length}`,
    );
  }
  const idPattern = limits.questionIdPattern === undefined ? undefined : new RegExp(limits.questionIdPattern);
  for (const [id, question] of questions) {
    if (idPattern !== undefined && !idPattern.test(id)) {
      throw invalid(`${provider} question ID "${id}" must match ${limits.questionIdPattern}`);
    }
    if (question.type === "choice" && limits.maxChoiceOptions !== undefined) {
      const options = Object.keys(question.criteria).length;
      if (options > limits.maxChoiceOptions) {
        throw invalid(
          `${provider} accepts at most ${limits.maxChoiceOptions} options; questions.${id} has ${options}`,
        );
      }
    }
    if (question.type === "score" && limits.maxScoreLevels !== undefined) {
      const levels = question.criteria.length;
      if (levels > limits.maxScoreLevels) {
        throw invalid(
          `${provider} accepts at most ${limits.maxScoreLevels} score levels; questions.${id} has ${levels}`,
        );
      }
    }
  }
  if (limits.truncatesInput && limits.contextTokens !== undefined) {
    const estimate = estimateTokens(request);
    const budget = Math.floor(limits.contextTokens * TRUNCATION_HEADROOM);
    if (estimate > budget) {
      throw new DecideError(
        "capacity",
        `${provider} truncates long input; estimated ${estimate} tokens exceeds the ${budget}-token budget`,
      );
    }
  }
}

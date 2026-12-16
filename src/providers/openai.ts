import { postJson } from "../http.ts";
import type { NativeRequest, ProviderAnswer, Question } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import { asNumber, asOptionalNumber, asString, bad, isRecord, parseUpstream, parseUsage } from "./parse.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";

export const OPENAI_URL = "https://api.openai.com/v1/decisions";

/** OpenAI Decisions guide, verified 2026-11-07: 400 questions; 2–10 Score levels. */
export const OPENAI_LIMITS: ProviderLimits = {
  maxQuestions: 400,
  maxScoreLevels: 10,
  truncatesInput: false,
  // Observed: probabilities rounded to 0.01.
  probabilityTolerance: 0.011,
};

/** Translate one standard question to the Decisions wire format. */
export function toOpenAiQuestion(name: string, question: Question): Record<string, unknown> {
  switch (question.type) {
    case "noul": {
      // Decisions has no true/false descriptions; carry them in the instructions.
      const instructions =
        question.criteria === undefined
          ? question.instructions
          : `${question.instructions}\nTrue means: ${question.criteria.true}\nFalse means: ${question.criteria.false}`;
      return { type: "predicate", name, instructions };
    }
    case "choice":
      return {
        type: "choice",
        name,
        instructions: question.instructions,
        choices: Object.entries(question.criteria).map(([value, description]) => ({ value, description })),
      };
    case "score":
      return {
        type: "score",
        name,
        instructions: question.instructions,
        levels: question.criteria.map((label) => ({ label, description: label })),
      };
  }
}

/** Standard state becomes Decisions `input` text. */
export function toOpenAiInput(state: NativeRequest["state"]): string {
  return typeof state === "string" ? state : JSON.stringify(state);
}

function parseChoiceProbabilities(where: string, value: unknown): Record<string, number> {
  if (!Array.isArray(value)) throw bad(`${where} must be an array`);
  const result: Record<string, number> = Object.create(null);
  value.forEach((entry: unknown, index) => {
    if (!isRecord(entry)) throw bad(`${where}[${index}] must be an object`);
    const key = asString(`${where}[${index}].value`, entry.value);
    if (Object.hasOwn(result, key)) throw bad(`${where} repeats value ${key}`);
    result[key] = asNumber(`${where}[${index}].probability`, entry.probability);
  });
  return result;
}

function parseScoreProbabilities(where: string, value: unknown): Record<string, number> {
  if (!Array.isArray(value)) throw bad(`${where} must be an array`);
  const result: Record<string, number> = Object.create(null);
  value.forEach((entry: unknown, index) => {
    if (!isRecord(entry)) throw bad(`${where}[${index}] must be an object`);
    const level = asNumber(`${where}[${index}].value`, entry.value);
    if (!Number.isInteger(level)) throw bad(`${where}[${index}].value must be an integer level`);
    const key = String(level);
    if (Object.hasOwn(result, key)) throw bad(`${where} repeats level ${key}`);
    result[key] = asNumber(`${where}[${index}].probability`, entry.probability);
  });
  return result;
}

/** Translate the Decisions answer array back to the standard answer map. */
export function parseOpenAiAnswers(value: unknown): Record<string, ProviderAnswer> {
  if (!Array.isArray(value)) throw bad("Decisions answers must be an array");
  const answers: Record<string, ProviderAnswer> = Object.create(null);
  value.forEach((raw: unknown, index) => {
    if (!isRecord(raw)) throw bad(`answers[${index}] must be an object`);
    const name = asString(`answers[${index}].name`, raw.name);
    const where = `answers.${name}`;
    if (Object.hasOwn(answers, name)) throw bad(`Decisions answered ${name} twice`);
    switch (raw.type) {
      case "refusal":
        // A refusal is never a judgment.
        throw bad(`provider refused to answer questions.${name}`);
      case "predicate":
        answers[name] = { type: "noul", probability: asNumber(`${where}.probability`, raw.probability) };
        break;
      case "choice":
        answers[name] = {
          type: "choice",
          choice: asString(`${where}.choice`, raw.choice),
          probabilities: parseChoiceProbabilities(`${where}.probabilities`, raw.probabilities),
          confidence: asOptionalNumber(`${where}.confidence`, raw.confidence),
        };
        break;
      case "score":
        answers[name] = {
          type: "score",
          score: asNumber(`${where}.score`, raw.score),
          probabilities: parseScoreProbabilities(`${where}.probabilities`, raw.probabilities),
          confidence: asOptionalNumber(`${where}.confidence`, raw.confidence),
        };
        break;
      default:
        // The upstream value is not repeated: provider bodies are untrusted and may echo request text.
        throw bad(`${where}.type is not a known answer type`);
    }
  });
  return answers;
}

export class OpenAiProvider implements Provider {
  readonly name = "openai";
  readonly limits = OPENAI_LIMITS;
  private readonly key: string;
  private readonly url: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly redactErrorBody: boolean;

  constructor(options: {
    readonly key: string;
    readonly url?: string;
    readonly fetchImpl?: typeof fetch;
    readonly redactErrorBody?: boolean;
  }) {
    this.key = options.key;
    this.url = options.url ?? OPENAI_URL;
    this.fetchImpl = options.fetchImpl;
    this.redactErrorBody = options.redactErrorBody === true;
  }

  async evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult> {
    const response = await postJson(this.url, {
      headers: { authorization: `Bearer ${this.key}` },
      body: {
        model: context.model,
        input: toOpenAiInput(request.state),
        questions: Object.entries(request.questions).map(([name, question]) => toOpenAiQuestion(name, question)),
      },
      signal: context.signal,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.redactErrorBody ? { redactErrorBody: true } : {}),
    });
    if (!isRecord(response.body)) throw bad("Decisions response must be a JSON object");
    return {
      answers: parseUpstream(this.redactErrorBody, () => parseOpenAiAnswers((response.body as Record<string, unknown>).answers)),
      model: typeof response.body.model === "string" ? response.body.model : context.model,
      usage: parseUsage(response.body.usage),
    };
  }
}

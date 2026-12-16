import { DecideError } from "../errors.ts";
import { postJson } from "../http.ts";
import type { NativeRequest, Question, Usage } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import { bad, isRecord, parseSystemOneAnswers, parseUpstream } from "./parse.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";

export const GEMINI_URL = "https://generativelanguage.googleapis.com/v1beta/decisions";
export const GEMINI_MODELS = ["gemini-decision-1", "gemini-decision-2"] as const;
export type GeminiModel = (typeof GEMINI_MODELS)[number];

/**
 * Documented at https://aistudio.google.com/docs/decisions-api.md (verified 2026-12-15):
 * 1-1,000 questions; 2-255 choice options; 2-255 score levels; 262,144-token context;
 * question keys must match [A-Za-z0-9_-]{1,64}.
 */
export const GEMINI_LIMITS: ProviderLimits = {
  maxQuestions: 1_000,
  maxChoiceOptions: 255,
  maxScoreLevels: 255,
  contextTokens: 262_144,
  questionIdPattern: "^[A-Za-z0-9_-]{1,64}$",
  rejectsEmptyState: true,
  truncatesInput: false,
  // Observed in official examples: rounded per-option/level probabilities can sum to 0.999 or 1.01.
  probabilityTolerance: 0.015,
};

export function isGeminiModel(model: string): model is GeminiModel {
  return (GEMINI_MODELS as readonly string[]).includes(model);
}

/** Translate one standard question to the Google Decisions API wire format. */
export function toGeminiQuestion(question: Question): Record<string, unknown> {
  switch (question.type) {
    case "noul":
      return {
        type: "noul",
        instructions: question.instructions,
        ...(question.criteria === undefined
          ? {}
          : {
              criteria: {
                true_description: question.criteria.true,
                false_description: question.criteria.false,
              },
            }),
      };
    case "choice":
      return {
        type: "choice",
        instructions: question.instructions,
        criteria: question.criteria,
      };
    case "score":
      return {
        type: "score",
        instructions: question.instructions,
        criteria: question.criteria,
      };
  }
}

/** Google Decisions expects text or Content blocks; serialize JSON objects/arrays as text. */
export function toGeminiInput(state: NativeRequest["state"]): string {
  return typeof state === "string" ? state : JSON.stringify(state);
}

/** Map Google Decisions usage (`total_input_tokens`, `total_output_tokens`) to standard Usage. */
export function parseGeminiUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const usage: { input_tokens?: number; output_tokens?: number } = {};
  if (typeof value.total_input_tokens === "number") usage.input_tokens = value.total_input_tokens;
  if (typeof value.total_output_tokens === "number") usage.output_tokens = value.total_output_tokens;
  return usage;
}

export class GeminiProvider implements Provider {
  readonly name = "gemini";
  readonly limits = GEMINI_LIMITS;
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
    this.url = options.url ?? GEMINI_URL;
    this.fetchImpl = options.fetchImpl;
    this.redactErrorBody = options.redactErrorBody === true;
  }

  async evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult> {
    if (!isGeminiModel(context.model)) {
      throw new DecideError("policy", `Gemini model must be one of ${GEMINI_MODELS.join(", ")}`);
    }
    const input = toGeminiInput(request.state);
    if (input.length === 0) {
      throw new DecideError("invalid_input", "gemini input must not be empty");
    }
    const questions = Object.fromEntries(
      Object.entries(request.questions).map(([id, question]) => [id, toGeminiQuestion(question)]),
    );
    const response = await postJson(this.url, {
      headers: { "x-goog-api-key": this.key },
      body: { model: context.model, input, questions },
      signal: context.signal,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.redactErrorBody ? { redactErrorBody: true } : {}),
    });
    if (!isRecord(response.body)) throw bad("Gemini Decisions response must be a JSON object");
    return {
      answers: parseUpstream(this.redactErrorBody, () => parseSystemOneAnswers((response.body as Record<string, unknown>).answers)),
      model: typeof response.body.model === "string" ? response.body.model : context.model,
      usage: parseGeminiUsage(response.body.usage),
    };
  }
}

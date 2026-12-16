import { postJson } from "../http.ts";
import type { NativeRequest } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import { bad, isRecord, parseSystemOneAnswers, parseUpstream, parseUsage } from "./parse.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";

export const JEV_URL = "https://api.typesafe.ai/v1/systemone";

/** Documented at https://docs.typesafe.ai/api.md and /models.md. */
export const JEV_LIMITS: ProviderLimits = {
  maxChoiceOptions: 255,
  maxScoreLevels: 10,
  // Request context; the API also enforces 32k tokens for state plus one question.
  contextTokens: 64_000,
  truncatesInput: false,
  // Compatibility tolerance from recorded 1.13 responses rounded to 0.01.
  // Current 1.14 docs do not guarantee that precision.
  probabilityTolerance: 0.011,
};

export class JevProvider implements Provider {
  readonly name = "jev";
  readonly limits = JEV_LIMITS;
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
    this.url = options.url ?? JEV_URL;
    this.fetchImpl = options.fetchImpl;
    this.redactErrorBody = options.redactErrorBody === true;
  }

  async evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult> {
    const response = await postJson(this.url, {
      headers: { authorization: `Bearer ${this.key}` },
      body: { model: context.model, state: request.state, questions: request.questions },
      signal: context.signal,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.redactErrorBody ? { redactErrorBody: true } : {}),
    });
    if (!isRecord(response.body)) throw bad("Jev response must be a JSON object");
    const model = typeof response.body.model === "string" ? response.body.model : context.model;
    return {
      answers: parseUpstream(this.redactErrorBody, () => parseSystemOneAnswers((response.body as Record<string, unknown>).answers)),
      model,
      usage: parseUsage(response.body.usage),
    };
  }
}

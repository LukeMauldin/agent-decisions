import { DecideError } from "../errors.ts";
import { postJson } from "../http.ts";
import type { NativeRequest } from "../types.ts";
import type { ProviderLimits } from "../validate.ts";
import { bad, isRecord, parseSystemOneAnswers, parseUpstream, parseUsage } from "./parse.ts";
import type { Provider, ProviderCallContext, ProviderResult } from "./types.ts";

export const CLEF_MODELS = ["clef", "clef-flash", "clef-2"] as const;
export type ClefModel = (typeof CLEF_MODELS)[number];

/** Documented at https://developers.cloudflare.com/workers-ai/models/clef-2/. */
export const CLEF_LIMITS: ProviderLimits = {
  maxQuestions: 64,
  contextTokens: 65_536,
  // "Long text state is truncated to fit the model's token limit."
  truncatesInput: true,
  // Observed: probabilities rounded to 0.0001.
  probabilityTolerance: 0.002,
};

const ACCOUNT_ID = /^[0-9a-f]{32}$/;

export function clefUrl(accountId: string, model: ClefModel): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/${model}`;
}

export function isClefModel(model: string): model is ClefModel {
  return (CLEF_MODELS as readonly string[]).includes(model);
}

/** Cloudflare wraps results as `{result, success, errors, messages}`. */
function unwrap(body: unknown, redactErrorBody = false): Record<string, unknown> {
  if (!isRecord(body)) throw bad("Clef response must be a JSON object");
  if (body.success !== true) {
    const errors = redactErrorBody
      ? "details redacted"
      : Array.isArray(body.errors)
        ? JSON.stringify(body.errors).slice(0, 300)
        : "no errors reported";
    throw bad(`Clef reported failure: ${errors}`);
  }
  if (!isRecord(body.result)) throw bad("Clef response has no result object");
  return body.result;
}

export class ClefProvider implements Provider {
  readonly name = "clef";
  readonly limits = CLEF_LIMITS;
  private readonly key: string;
  private readonly accountId: string;
  private readonly url: ((model: ClefModel) => string) | undefined;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly redactErrorBody: boolean;

  constructor(options: {
    readonly key: string;
    readonly accountId: string;
    readonly url?: (model: ClefModel) => string;
    readonly fetchImpl?: typeof fetch;
    readonly redactErrorBody?: boolean;
  }) {
    if (!ACCOUNT_ID.test(options.accountId)) {
      throw new DecideError("policy", "Clef account_id must be 32 lowercase hex characters");
    }
    this.key = options.key;
    this.accountId = options.accountId;
    this.url = options.url;
    this.fetchImpl = options.fetchImpl;
    this.redactErrorBody = options.redactErrorBody === true;
  }

  async evaluate(request: NativeRequest, context: ProviderCallContext): Promise<ProviderResult> {
    if (!isClefModel(context.model)) {
      throw new DecideError("policy", `Clef model must be one of ${CLEF_MODELS.join(", ")}`);
    }
    const url = this.url === undefined ? clefUrl(this.accountId, context.model) : this.url(context.model);
    const response = await postJson(url, {
      headers: { authorization: `Bearer ${this.key}` },
      // The model is named in both the URL and the body; the body field is required.
      body: { model: context.model, state: request.state, questions: request.questions },
      signal: context.signal,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.redactErrorBody ? { redactErrorBody: true } : {}),
    });
    const result = unwrap(response.body, this.redactErrorBody);
    return {
      answers: parseUpstream(this.redactErrorBody, () => parseSystemOneAnswers(result.answers)),
      model: typeof result.model === "string" ? result.model : context.model,
      usage: parseUsage(result.usage),
    };
  }
}

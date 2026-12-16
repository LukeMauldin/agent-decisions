import { DecideError } from "../errors.ts";
import { postJson } from "../http.ts";
import type { JsonObject } from "../types.ts";
import { TRUNCATION_HEADROOM } from "../validate.ts";
import { bad, isRecord } from "./parse.ts";

export const CLAIRIC_MODELS = ["clairic", "@cf/cloudflare/clairic"] as const;
export type ClairicModel = (typeof CLAIRIC_MODELS)[number];

/**
 * Documented at https://developers.cloudflare.com/workers-ai/models/clairic/index.md (verified 2026-12-04).
 * The vendor page contradicts itself on whether oversized text state is truncated or rejected;
 * enforce the conservative 75% pre-flight headroom budget against the 65,273-token prompt limit.
 */
export const CLAIRIC_LIMITS = {
  contextTokens: 65_536,
  promptTokens: 65_273,
  truncatesInput: true,
} as const;

const ACCOUNT_ID = /^[0-9a-f]{32}$/;
const FIELD_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export type ExtractRequest = {
  readonly kind: "extract";
  readonly state: string;
  readonly fields: Readonly<Record<string, JsonObject>>;
  readonly reference_date?: string;
  readonly options?: JsonObject;
};

export type ClairicUsage = {
  readonly state_tokens?: number;
  readonly image_tokens?: number;
  readonly schema_tokens?: number;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly passes?: number;
};

export type ClairicResult = {
  readonly model: string;
  readonly answers: Readonly<Record<string, unknown>>;
  readonly truncated: boolean;
  readonly usage: ClairicUsage | null;
  readonly warnings: readonly string[];
};

export function clairicUrl(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/cloudflare/clairic`;
}

export function isClairicModel(model: string): model is ClairicModel {
  return (CLAIRIC_MODELS as readonly string[]).includes(model);
}

function invalid(message: string): DecideError {
  return new DecideError("invalid_input", message);
}

function isValidIsoDate(value: string): boolean {
  if (!ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Validate a schema_version 2 extraction request for Cloudflare Clairic. */
export function validateExtractRequest(value: unknown): ExtractRequest {
  if (!isRecord(value)) throw invalid("extract request must be a JSON object");
  if (value.schema_version !== 2) {
    throw invalid("extract requests require schema_version: 2; use decide example --type extract");
  }
  const allowed = ["schema_version", "state", "fields", "reference_date", "options"];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`extract request: unknown field "${key}"`);
  }
  if (typeof value.state !== "string" || value.state.length === 0) {
    throw invalid("extract request state must be a non-empty string");
  }
  if (!isRecord(value.fields) || Object.keys(value.fields).length === 0) {
    throw invalid("extract request fields must be a non-empty object keyed by field name");
  }
  const fields: Record<string, JsonObject> = Object.create(null);
  for (const [name, spec] of Object.entries(value.fields)) {
    if (!FIELD_ID.test(name)) {
      throw invalid(`field name "${name}" must match ${FIELD_ID.source}`);
    }
    if (!isRecord(spec) || typeof spec.type !== "string" || spec.type.trim() === "") {
      throw invalid(`fields.${name} must be an object with a non-empty string "type"`);
    }
    fields[name] = spec as JsonObject;
  }
  let referenceDate: string | undefined;
  if (value.reference_date !== undefined) {
    if (typeof value.reference_date !== "string" || !isValidIsoDate(value.reference_date)) {
      throw invalid("extract request reference_date must be a valid ISO date (YYYY-MM-DD)");
    }
    referenceDate = value.reference_date;
  }
  let options: JsonObject | undefined;
  if (value.options !== undefined) {
    if (!isRecord(value.options)) {
      throw invalid("extract request options must be an object");
    }
    options = value.options as JsonObject;
  }
  return {
    kind: "extract",
    state: value.state,
    fields,
    ...(referenceDate === undefined ? {} : { reference_date: referenceDate }),
    ...(options === undefined ? {} : { options }),
  };
}

/** Conservative token estimate for Clairic pre-flight sizing (UTF-8 bytes / 3). */
export function estimateExtractTokens(request: ExtractRequest): number {
  const body = JSON.stringify({
    state: request.state,
    fields: request.fields,
    ...(request.reference_date === undefined ? {} : { reference_date: request.reference_date }),
    ...(request.options === undefined ? {} : { options: request.options }),
  });
  return Math.ceil(Buffer.byteLength(body, "utf8") / 3);
}

/** Enforce conservative pre-flight budget before calling Clairic. */
export function validateExtractForClairic(request: ExtractRequest): void {
  const estimate = estimateExtractTokens(request);
  const budget = Math.floor(CLAIRIC_LIMITS.promptTokens * TRUNCATION_HEADROOM);
  if (estimate > budget) {
    throw new DecideError(
      "capacity",
      `clairic input size exceeds conservative pre-flight budget; estimated ${estimate} tokens > ${budget}`,
    );
  }
}

function unwrap(body: unknown, redactErrorBody = false): Record<string, unknown> {
  if (!isRecord(body)) throw bad("Clairic response must be a JSON object");
  if (body.success !== true) {
    const errors = redactErrorBody
      ? "details redacted"
      : Array.isArray(body.errors)
        ? JSON.stringify(body.errors).slice(0, 300)
        : "no errors reported";
    throw bad(`Clairic reported failure: ${errors}`);
  }
  if (!isRecord(body.result)) throw bad("Clairic response has no result object");
  return body.result;
}

function parseClairicUsage(value: unknown): ClairicUsage | null {
  if (!isRecord(value)) return null;
  const usage: {
    state_tokens?: number;
    image_tokens?: number;
    schema_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
    passes?: number;
  } = {};
  if (typeof value.state_tokens === "number") usage.state_tokens = value.state_tokens;
  if (typeof value.image_tokens === "number") usage.image_tokens = value.image_tokens;
  if (typeof value.schema_tokens === "number") usage.schema_tokens = value.schema_tokens;
  if (typeof value.input_tokens === "number") usage.input_tokens = value.input_tokens;
  if (typeof value.output_tokens === "number") usage.output_tokens = value.output_tokens;
  if (typeof value.passes === "number") usage.passes = value.passes;
  return usage;
}

/** Verify character-offset spans reported for extracted text answers against the sent state. */
export function verifyClairicSpans(state: string, answers: Readonly<Record<string, unknown>>): string[] {
  const warnings: string[] = [];
  for (const [name, raw] of Object.entries(answers)) {
    if (!isRecord(raw)) continue;
    if (
      raw.type === "text" &&
      typeof raw.value === "string" &&
      Array.isArray(raw.span) &&
      raw.span.length === 2 &&
      typeof raw.span[0] === "number" &&
      typeof raw.span[1] === "number"
    ) {
      const [start, end] = raw.span;
      const sliced = state.slice(start, end);
      if (sliced !== raw.value) {
        warnings.push(`span_mismatch: fields.${name} span [${start},${end}] does not match extracted value`);
      }
    }
  }
  return warnings;
}

export class ClairicClient {
  readonly name = "clairic";
  private readonly key: string;
  private readonly url: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly redactErrorBody: boolean;

  constructor(options: {
    readonly key: string;
    readonly accountId: string;
    readonly url?: string;
    readonly fetchImpl?: typeof fetch;
    readonly redactErrorBody?: boolean;
  }) {
    if (!ACCOUNT_ID.test(options.accountId)) {
      throw new DecideError("policy", "Clairic account_id must be 32 lowercase hex characters");
    }
    this.key = options.key;
    this.url = options.url ?? clairicUrl(options.accountId);
    this.fetchImpl = options.fetchImpl;
    this.redactErrorBody = options.redactErrorBody === true;
  }

  async extract(
    request: ExtractRequest,
    context: { readonly model: string; readonly signal: AbortSignal },
  ): Promise<ClairicResult> {
    if (!isClairicModel(context.model)) {
      throw new DecideError("policy", `Clairic model must be one of ${CLAIRIC_MODELS.join(", ")}`);
    }
    validateExtractForClairic(request);
    const body: Record<string, unknown> = {
      model: context.model,
      state: request.state,
      fields: request.fields,
      ...(request.reference_date === undefined ? {} : { reference_date: request.reference_date }),
      ...(request.options === undefined ? {} : { options: request.options }),
    };
    const response = await postJson(this.url, {
      headers: { authorization: `Bearer ${this.key}` },
      body,
      signal: context.signal,
      ...(this.fetchImpl === undefined ? {} : { fetchImpl: this.fetchImpl }),
      ...(this.redactErrorBody ? { redactErrorBody: true } : {}),
    });
    const result = unwrap(response.body, this.redactErrorBody);
    if (!isRecord(result.answers)) throw bad("Clairic response answers must be an object");
    for (const name of Object.keys(request.fields)) {
      if (!Object.hasOwn(result.answers, name)) {
        throw bad(`Clairic response omitted fields.${name}`);
      }
      const answer = result.answers[name];
      if (!isRecord(answer) || typeof answer.type !== "string" || answer.type.trim() === "") {
        throw bad(`Clairic response answers.${name} must be a typed answer object`);
      }
    }
    const truncated = result.truncated === true;
    const warnings = verifyClairicSpans(request.state, result.answers);
    if (truncated) {
      warnings.unshift("truncated: Clairic reported an incomplete or invalid generated answer");
    }
    return {
      model: typeof result.model === "string" ? result.model : context.model,
      answers: result.answers,
      truncated,
      usage: parseClairicUsage(result.usage),
      warnings,
    };
  }
}

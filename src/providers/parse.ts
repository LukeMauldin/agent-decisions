import { DecideError } from "../errors.ts";
import type { ProviderAnswer, Usage } from "../types.ts";

/** Helpers for reading provider response bodies, which are untrusted input. */

export function bad(message: string): DecideError {
  return new DecideError("invalid_response", message);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asNumber(where: string, value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw bad(`${where} must be a finite number`);
  }
  return value;
}

export function asOptionalNumber(where: string, value: unknown): number | null {
  return value === undefined || value === null ? null : asNumber(where, value);
}

export function asString(where: string, value: unknown): string {
  if (typeof value !== "string") {
    throw bad(`${where} must be a string`);
  }
  return value;
}

export function asNumberMap(where: string, value: unknown): Record<string, number> {
  if (!isRecord(value)) {
    throw bad(`${where} must be an object of probabilities`);
  }
  const result: Record<string, number> = Object.create(null);
  for (const [key, entry] of Object.entries(value)) {
    result[key] = asNumber(`${where}.${key}`, entry);
  }
  return result;
}

/** Map provider-reported token usage; unknown fields are ignored. */
export function parseUsage(value: unknown): Usage | null {
  if (!isRecord(value)) return null;
  const usage: { input_tokens?: number; output_tokens?: number; cached_input_tokens?: number; cache_write_input_tokens?: number } = {};
  if (typeof value.input_tokens === "number") usage.input_tokens = value.input_tokens;
  if (typeof value.output_tokens === "number") usage.output_tokens = value.output_tokens;
  if (isRecord(value.input_tokens_details)) {
    const details = value.input_tokens_details;
    if (typeof details.cached_tokens === "number" && Number.isFinite(details.cached_tokens) && details.cached_tokens >= 0) usage.cached_input_tokens = details.cached_tokens;
    if (typeof details.cache_write_tokens === "number" && Number.isFinite(details.cache_write_tokens) && details.cache_write_tokens >= 0) usage.cache_write_input_tokens = details.cache_write_tokens;
  }
  return usage;
}

/**
 * Run a parser over an untrusted provider body. With `redact`, a validation
 * failure keeps its category but loses its message, which can quote upstream
 * keys or values (hosted runtimes, `redactErrorBody`).
 */
export function parseUpstream<T>(redact: boolean, parse: () => T): T {
  if (!redact) return parse();
  try {
    return parse();
  } catch (error) {
    if (error instanceof DecideError) {
      throw new DecideError(error.category, "provider response failed validation (details redacted)", {
        outcomeUnknown: error.outcomeUnknown,
      });
    }
    throw error;
  }
}

/**
 * Parse the System One answer map shared by Jev, Clef, and Gemini:
 * `{id: {type: "choice"|"score"|"noul", ...}}`. Score probabilities are keyed
 * by level index, matching the standard format.
 */
export function parseSystemOneAnswers(value: unknown): Record<string, ProviderAnswer> {
  if (!isRecord(value)) {
    throw bad("response answers must be an object keyed by question ID");
  }
  const answers: Record<string, ProviderAnswer> = Object.create(null);
  for (const [id, raw] of Object.entries(value)) {
    const where = `answers.${id}`;
    if (!isRecord(raw)) throw bad(`${where} must be an object`);
    switch (raw.type) {
      case "noul":
        answers[id] = { type: "noul", probability: asNumber(`${where}.noul`, raw.noul) };
        break;
      case "choice":
        answers[id] = {
          type: "choice",
          choice: asString(`${where}.choice`, raw.choice),
          probabilities: asNumberMap(`${where}.probabilities`, raw.probabilities),
          confidence: asOptionalNumber(`${where}.confidence`, raw.confidence),
        };
        break;
      case "score":
        answers[id] = {
          type: "score",
          score: asNumber(`${where}.score`, raw.score),
          probabilities: asNumberMap(`${where}.probabilities`, raw.probabilities),
          confidence: asOptionalNumber(`${where}.confidence`, raw.confidence),
        };
        break;
      default:
        // The upstream value is not repeated: provider bodies are untrusted and may echo request text.
        throw bad(`${where}.type is not a known answer type`);
    }
  }
  return answers;
}

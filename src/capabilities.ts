import { DecideError } from "./errors.ts";
import { CLAIRIC_LIMITS } from "./providers/clairic.ts";
import { CLEF_LIMITS } from "./providers/clef.ts";
import { GEMINI_LIMITS } from "./providers/gemini.ts";
import { JEV_LIMITS } from "./providers/jev.ts";
import { OPENAI_LIMITS } from "./providers/openai.ts";

export function capabilities(provider: string) {
  if (provider === "clairic") {
    return {
      provider: "clairic",
      contract_version: 2,
      kind: "extract" as const,
      command: "extract",
      field_types: [
        "text",
        "date",
        "time",
        "datetime",
        "duration",
        "number",
        "boolean",
        "enum",
        "object",
        "list",
        "compute",
        "estimate",
      ],
      state_types: ["text"],
      state_transport: "native_text",
      images: false,
      documents: false,
      limits: CLAIRIC_LIMITS,
      validation_limits:
        "Local extract schema and conservative pre-flight token budget only; no authentication, model availability, semantic correctness, or provider acceptance check.",
    };
  }
  const providers = { jev: JEV_LIMITS, clef: CLEF_LIMITS, openai: OPENAI_LIMITS, gemini: GEMINI_LIMITS };
  if (!Object.hasOwn(providers, provider))
    throw new DecideError("invalid_input", "--provider must be jev, clef, openai, gemini, or clairic");
  const limits = providers[provider as keyof typeof providers];
  return {
    provider,
    contract_version: 2,
    kind: "eval" as const,
    command: "eval",
    question_types: ["predicate", "choice", "score"],
    state_types: ["text", "json_object", "json_array"],
    state_transport:
      provider === "openai" || provider === "gemini" ? "json_serialized_as_text" : "native_json_or_text",
    images: false,
    conversation_items: false,
    cache_controls: false,
    ...(provider === "gemini" ? { paid_tier_required: true } : {}),
    limits,
    undocumented_limits: ["maxQuestions", "maxChoiceOptions", "maxScoreLevels", "contextTokens"].filter(
      (k) => !(k in limits),
    ),
    validation_limits:
      "Local schema and listed provider bounds only; no authentication, model availability, semantic correctness, or provider acceptance check.",
  };
}

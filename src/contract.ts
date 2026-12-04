import { DecideError } from "./errors.ts";
import type { Envelope } from "./envelope.ts";
import type { NativeRequest } from "./types.ts";
import { validateRequest } from "./validate.ts";

export const CONTRACT_VERSION = 2;
const fail = (message: string): never => {
  throw new DecideError("invalid_input", message);
};
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The legacy representation remains private to adapters, stored records and version-1 sets. */
export function parseNativeRequest(value: unknown): NativeRequest {
  if (!object(value) || value.schema_version !== CONTRACT_VERSION) {
    return fail(
      "native requests require schema_version: 2; use decide example --type predicate or decide migrate --request FILE",
    );
  }
  for (const key of Object.keys(value))
    if (!["schema_version", "state", "questions"].includes(key)) fail(`request: unknown field ${key}`);
  if (!object(value.questions)) return fail("questions must be an object keyed by question ID");
  const questions = Object.fromEntries(
    Object.entries(value.questions).map(([id, raw]) => {
      if (!object(raw)) return fail(`questions.${id} must be an object`);
      const field = raw.type === "choice" ? "options" : raw.type === "score" ? "levels" : "criteria";
      if (!["predicate", "choice", "score"].includes(String(raw.type)))
        fail(`questions.${id}.type must be predicate, choice, or score`);
      for (const key of Object.keys(raw))
        if (!["type", "question", field].includes(key))
          fail(`questions.${id}: unknown field ${key}; use question and ${field}`);
      return [
        id,
        {
          type: raw.type === "predicate" ? "noul" : raw.type,
          instructions: raw.question,
          ...(raw[field] === undefined ? {} : { criteria: raw[field] }),
        },
      ];
    }),
  );
  try {
    return validateRequest({ state: value.state, questions });
  } catch (error) {
    if (!(error instanceof DecideError)) throw error;
    let message = error.message;
    for (const [id, raw] of Object.entries(value.questions)) {
      const type = (raw as Record<string, unknown>).type;
      message = message
        .replaceAll(`questions.${id}.instructions`, `questions.${id}.question`)
        .replaceAll(
          `questions.${id}.criteria`,
          `questions.${id}.${type === "choice" ? "options" : type === "score" ? "levels" : "criteria"}`,
        );
    }
    throw new DecideError(error.category, message, { cause: error });
  }
}

export function nativeRequestV2(request: NativeRequest): Record<string, unknown> {
  return {
    schema_version: CONTRACT_VERSION,
    state: request.state,
    questions: Object.fromEntries(
      Object.entries(request.questions).map(([id, q]) => [
        id,
        {
          type: q.type === "noul" ? "predicate" : q.type,
          question: q.instructions,
          ...(q.criteria === undefined
            ? {}
            : { [q.type === "choice" ? "options" : q.type === "score" ? "levels" : "criteria"]: q.criteria }),
        },
      ]),
    ),
  };
}

export function exampleRequest(type: string): Record<string, unknown> {
  const base = { schema_version: CONTRACT_VERSION, state: { message: "Please refund the duplicate charge." } };
  switch (type) {
    case "predicate":
      return {
        ...base,
        questions: {
          refund_requested: {
            type,
            question: "Does state.message request a refund?",
            criteria: {
              true: "The sender asks to receive money back.",
              false: "The sender does not ask to receive money back, including asking only about policy.",
            },
          },
        },
      };
    case "choice":
      return {
        ...base,
        questions: {
          topic: {
            type,
            question: "Which topic best describes state.message?",
            options: { refund: "A request to receive money back.", other: "A topic outside refund requests." },
          },
        },
      };
    case "score":
      return {
        ...base,
        questions: {
          urgency: {
            type,
            question: "What urgency is explicitly expressed in state.message?",
            levels: ["No time constraint stated", "A future deadline stated", "Immediate action requested"],
          },
        },
      };
    case "extract":
      return {
        schema_version: CONTRACT_VERSION,
        state: "Invoice INV-2291 issued 2026-09-02, net 30. Subtotal $1000.00, shipping $80.00.",
        fields: {
          invoice_number: { type: "text" },
          due_date: { type: "date", instructions: "Issue date plus net payment days" },
          total: { type: "number", decimals: 2, unit: "USD", instructions: "Total amount due including shipping" },
        },
      };
    case "compare":
      return {
        schema_version: CONTRACT_VERSION,
        positive_threshold: 0.5,
        referral: { min: 0.2, max: 0.8 },
        costs: { judges: { judge_a: 0.0001 }, reviewer: 0.01 },
        cases: [
          {
            id: "case_1",
            cohort: "representative",
            label: 0,
            scores: { judge_a: 0.05 },
            reviewer: 0,
            latency_ms: { judges: { judge_a: 180 }, reviewer: 1200 },
          },
          {
            id: "case_2",
            cohort: "representative",
            label: 1,
            scores: { judge_a: 0.45 },
            reviewer: 1,
            latency_ms: { judges: { judge_a: 190 }, reviewer: 1300 },
          },
        ],
      };
    default:
      return fail("--type must be predicate, choice, score, extract, or compare");
  }
}

const text = { type: "string", pattern: "\\S" };
const definitions = {
  predicate: {
    type: "object",
    additionalProperties: false,
    required: ["type", "question"],
    properties: {
      type: { const: "predicate" },
      question: text,
      criteria: {
        type: "object",
        additionalProperties: false,
        required: ["true", "false"],
        properties: { true: text, false: text },
      },
    },
  },
  choice: {
    type: "object",
    additionalProperties: false,
    required: ["type", "question", "options"],
    properties: {
      type: { const: "choice" },
      question: text,
      options: {
        type: "object",
        minProperties: 2,
        propertyNames: { allOf: [text, { not: { pattern: "^-?\\d+$" } }] },
        additionalProperties: text,
      },
    },
  },
  score: {
    type: "object",
    additionalProperties: false,
    required: ["type", "question", "levels"],
    properties: {
      type: { const: "score" },
      question: text,
      levels: { type: "array", minItems: 2, uniqueItems: true, items: text },
    },
  },
};
export const REQUEST_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  title: "decide native request v2",
  type: "object",
  additionalProperties: false,
  required: ["schema_version", "state", "questions"],
  properties: {
    schema_version: { const: CONTRACT_VERSION },
    state: { type: ["string", "object", "array"] },
    questions: {
      type: "object",
      minProperties: 1,
      propertyNames: { pattern: "^[A-Za-z0-9_.-]{1,100}$" },
      additionalProperties: { oneOf: Object.keys(definitions).map((k) => ({ $ref: `#/$defs/${k}` })) },
    },
  },
  $defs: definitions,
};

/** Public output is versioned separately from historical log/capture representations. */
export function publicEnvelope(envelope: Envelope): Record<string, unknown> {
  const { shadow, answers, ...rest } = envelope;
  return {
    ...rest,
    schema_version: CONTRACT_VERSION,
    calibration_status:
      envelope.set === null
        ? "not_applicable"
        : envelope.threshold_profile === null
          ? "not_evaluated"
          : shadow
            ? "provisional"
            : "calibrated",
    rule_evaluations: envelope.rule_evaluations ?? [],
    answers: Object.fromEntries(
      Object.entries(answers).map(([id, a]) => {
        const { confidence_derived, type, probabilities, ...fields } = a;
        const sortedProbabilities = Object.fromEntries(
          Object.entries(probabilities).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
        );
        return [
          id,
          {
            ...fields,
            probabilities: sortedProbabilities,
            type: type === "noul" ? "predicate" : type,
            distribution_concentration: confidence_derived,
          },
        ];
      }),
    ),
  };
}

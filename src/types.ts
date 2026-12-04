/** Standard internal request format and normalised answer types. */

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export type JsonObject = { readonly [key: string]: JsonValue };

/** `state` may be a string, an object, or an array. */
export type State = string | JsonObject | readonly JsonValue[];

export type NoulQuestion = {
  readonly type: "noul";
  readonly instructions: string;
  readonly criteria?: { readonly true: string; readonly false: string };
};

export type ChoiceQuestion = {
  readonly type: "choice";
  readonly instructions: string;
  /** Option key to description. */
  readonly criteria: Readonly<Record<string, string>>;
};

export type ScoreQuestion = {
  readonly type: "score";
  readonly instructions: string;
  /** Ordered levels, lowest first. */
  readonly criteria: readonly string[];
};

export type Question = NoulQuestion | ChoiceQuestion | ScoreQuestion;

export type Questions = Readonly<Record<string, Question>>;

export type NativeRequest = {
  readonly kind: "native";
  readonly state: State;
  readonly questions: Questions;
};

export type Request = NativeRequest;

/**
 * Answers as an adapter returns them after translating the provider's wire
 * format. Score probabilities are keyed by level index ("0".."n-1").
 */
export type ProviderAnswer =
  | { readonly type: "noul"; readonly probability: number }
  | {
      readonly type: "choice";
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence: number | null;
    }
  | {
      readonly type: "score";
      readonly score: number;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence: number | null;
    };

/** Internal normalised answers before v2 public envelope translation. */
export type Answer =
  | {
      readonly type: "noul";
      readonly probability: number;
      readonly probabilities: Readonly<Record<"true" | "false", number>>;
      readonly confidence_native: null;
      readonly confidence_derived: number;
    }
  | {
      readonly type: "choice";
      readonly choice: string;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence_native: number | null;
      readonly confidence_derived: number;
    }
  | {
      readonly type: "score";
      /** Probability-weighted level value in [0, n-1]. */
      readonly score: number;
      /** Most likely level index; the first maximum on ties. */
      readonly level: number;
      readonly legend: Readonly<Record<string, string>>;
      readonly probabilities: Readonly<Record<string, number>>;
      readonly confidence_native: number | null;
      readonly confidence_derived: number;
    };

export type Usage = {
  /** Included in input_tokens, never add these to the total again. */
  readonly cached_input_tokens?: number;
  readonly cache_write_input_tokens?: number;
  readonly input_tokens?: number;
  readonly output_tokens?: number;
};

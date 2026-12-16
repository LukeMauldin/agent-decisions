import type { BindingMeta } from "./bind.ts";
import type { DecideError, ErrorCategory } from "./errors.ts";
import type { RuleEvaluation } from "./sets.ts";
import type { Answer, Usage } from "./types.ts";

export const SCHEMA_VERSION = 1;

export type Outcome = "proceed" | "escalate" | "unresolved";

/** Internal version-1 envelope translated by `publicEnvelope` into the v2 CLI stdout output. */
export type Envelope = {
  readonly schema_version: typeof SCHEMA_VERSION;
  /** Identifies this call in the decision log; `decide feedback --id` refers to it. */
  readonly decision_id: string;
  /** null for native requests that returned answers but have no outcome rule. */
  readonly outcome: Outcome | null;
  readonly shadow: boolean;
  readonly request_sha256?: string | null;
  readonly validation?: { readonly checked: readonly string[]; readonly not_checked: readonly string[] };
  readonly rule_evaluations?: readonly RuleEvaluation[];
  readonly answers: Readonly<Record<string, Answer>>;
  readonly org: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly set: { readonly name: string; readonly version: number; readonly digest: string } | null;
  readonly threshold_profile: { readonly id: string; readonly calibrated: boolean } | null;
  readonly escalations: readonly { readonly question: string; readonly reason: string }[];
  /** BindRecord (with file) in CLI output; BindingMeta only when produced by a hosted service. */
  readonly bindings: readonly BindingMeta[];
  readonly timing_ms: number;
  readonly usage: Usage | null;
  readonly warnings: readonly string[];
  readonly error: { readonly category: ErrorCategory; readonly message: string } | null;
  /** True when a failed call may still have run at the provider. */
  readonly outcome_unknown: boolean;
};

export type EnvelopeContext = {
  readonly decisionId: string;
  readonly org: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  /** BindRecord (with file) in CLI output; BindingMeta only when produced by a hosted service. */
  readonly bindings: readonly BindingMeta[];
  readonly warnings: readonly string[];
  readonly timingMs: number;
};

export function answeredEnvelope(
  context: EnvelopeContext,
  answers: Readonly<Record<string, Answer>>,
  usage: Usage | null,
): Envelope {
  return {
    schema_version: SCHEMA_VERSION,
    decision_id: context.decisionId,
    outcome: null,
    shadow: false,
    answers,
    org: context.org,
    provider: context.provider,
    model: context.model,
    set: null,
    threshold_profile: null,
    escalations: [],
    bindings: context.bindings,
    timing_ms: context.timingMs,
    usage,
    warnings: context.warnings,
    error: null,
    outcome_unknown: false,
  };
}

/** Every failure still yields an envelope with outcome "unresolved". */
export function unresolvedEnvelope(context: EnvelopeContext, error: DecideError): Envelope {
  return {
    schema_version: SCHEMA_VERSION,
    decision_id: context.decisionId,
    outcome: "unresolved",
    shadow: false,
    answers: {},
    org: context.org,
    provider: context.provider,
    model: context.model,
    set: null,
    threshold_profile: null,
    escalations: [],
    bindings: context.bindings,
    timing_ms: context.timingMs,
    usage: null,
    warnings: context.warnings,
    error: { category: error.category, message: error.message },
    outcome_unknown: error.outcomeUnknown,
  };
}

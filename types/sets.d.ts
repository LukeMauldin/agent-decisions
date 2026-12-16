import type { Answer, Questions, State } from "./types.ts";
/**
 * Question sets. A set is a set.toml file owned by the calling
 * skill, with its threshold profiles in profiles.toml beside it; decide knows
 * nothing about any particular set.
 */
export type StateField = {
    readonly path: readonly string[];
    readonly type: "string" | "string_list";
    readonly optional: boolean;
} | {
    readonly path: readonly string[];
    readonly type: "enum";
    readonly values: readonly string[];
    readonly optional: boolean;
};
export type Rule = {
    readonly rule: "choice_in";
    readonly question: string;
    readonly options: readonly string[];
    readonly reason: string;
} | {
    readonly rule: "probability_at_least";
    readonly question: string;
    readonly threshold: string;
    readonly reason: string;
} | {
    readonly rule: "confidence_below";
    readonly question: string;
    readonly threshold: string;
    readonly reason: string;
};
export type Profile = {
    readonly id: string;
    readonly calibrated: boolean;
    readonly thresholds: Readonly<Record<string, number>>;
};
type CalibratedProfile = Profile & {
    readonly provider: string;
    readonly model: string;
    readonly setDigest: string;
};
export type QuestionSet = {
    readonly name: string;
    readonly version: number;
    readonly description: string;
    readonly digest: string;
    readonly guardsWrites: boolean;
    readonly failurePolicy: "escalate" | "proceed";
    readonly state: readonly StateField[];
    readonly questions: Questions;
    readonly rules: readonly Rule[];
    readonly provisional: Profile;
    readonly calibrated: readonly CalibratedProfile[];
};
/** Build a set from its parsed set.toml and profiles.toml. */
export declare function buildSet(rawSet: unknown, rawProfiles: unknown): QuestionSet;
/** Names used for the two set sources in error messages. */
export type SetSourceLabels = {
    readonly set: string;
    readonly profiles: string;
};
export declare const DEFAULT_SET_LABELS: SetSourceLabels;
/** Parse one TOML source of a set; a syntax error is invalid input naming the source. */
export declare function parseSetSource(text: string, label: string): unknown;
/**
 * Build a set from the text of set.toml and profiles.toml, with no filesystem
 * access. Errors name the sources by `labels` (file paths in the CLI).
 */
export declare function parseSetToml(setToml: string, profilesToml: string, labels?: SetSourceLabels): QuestionSet;
/** The calibrated profile for this provider and model, or the provisional one. */
export declare function profileFor(set: QuestionSet, provider: string, model: string): Profile;
/** Validate state against the set's declared fields. */
export declare function validateSetState(set: QuestionSet, state: State): State;
export type Escalation = {
    readonly question: string;
    readonly reason: string;
};
/** Apply the set's escalation rules to normalised answers. */
export declare function escalationsFor(set: QuestionSet, answers: Readonly<Record<string, Answer>>, profile: Profile): Escalation[];
export type RuleEvaluation = {
    readonly question: string;
    readonly metric: "choice" | "probability" | "distribution_concentration";
    readonly operator: "in" | ">=" | "<";
    readonly observed: string | number | null;
    readonly target: readonly string[] | number;
    readonly matched: boolean | null;
    readonly reason: string;
};
/** Report every rule, including those that did not fire; keep version-1 semantics. */
export declare function ruleEvaluations(set: QuestionSet, answers: Readonly<Record<string, Answer>>, profile: Profile): RuleEvaluation[];
export {};

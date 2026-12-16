import { DecideError } from "./errors.ts";
import { canonicalJson, sha256Hex } from "./log.ts";
import { parseToml } from "./toml.ts";
import type { Answer, Questions, State } from "./types.ts";
import { validateQuestions } from "./validate.ts";

/**
 * Question sets. A set is a set.toml file owned by the calling
 * skill, with its threshold profiles in profiles.toml beside it; decide knows
 * nothing about any particular set.
 */

export type StateField =
  | { readonly path: readonly string[]; readonly type: "string" | "string_list"; readonly optional: boolean }
  | { readonly path: readonly string[]; readonly type: "enum"; readonly values: readonly string[]; readonly optional: boolean };

export type Rule =
  | { readonly rule: "choice_in"; readonly question: string; readonly options: readonly string[]; readonly reason: string }
  | { readonly rule: "probability_at_least"; readonly question: string; readonly threshold: string; readonly reason: string }
  | { readonly rule: "confidence_below"; readonly question: string; readonly threshold: string; readonly reason: string };

export type Profile = {
  readonly id: string;
  readonly calibrated: boolean;
  readonly thresholds: Readonly<Record<string, number>>;
};

type CalibratedProfile = Profile & { readonly provider: string; readonly model: string; readonly setDigest: string };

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

/** Set files come from the caller, so a malformed one is invalid input. */
function defect(message: string): DecideError {
  return new DecideError("invalid_input", `set definition: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(where: string, value: unknown): string {
  if (typeof value !== "string" || value === "") throw defect(`${where} must be a non-empty string`);
  return value;
}

function strList(where: string, value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string" && v !== "")) {
    throw defect(`${where} must be a non-empty array of strings`);
  }
  return value as string[];
}

function thresholds(where: string, raw: Record<string, unknown>, skip: readonly string[]): Record<string, number> {
  const result: Record<string, number> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    if (skip.includes(key)) continue;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
      throw defect(`${where}.${key} must be a number in [0, 1]`);
    }
    result[key] = value;
  }
  return result;
}

function parseRule(where: string, raw: unknown, questions: Questions): Rule {
  if (!isRecord(raw)) throw defect(`${where} must be a table`);
  const question = str(`${where}.question`, raw.question);
  const asked = questions[question];
  if (asked === undefined) throw defect(`${where}.question ${question} is not a question of the set`);
  const reason = str(`${where}.reason`, raw.reason);
  switch (raw.rule) {
    case "choice_in": {
      if (asked.type !== "choice") throw defect(`${where}: choice_in needs a choice question`);
      const options = strList(`${where}.options`, raw.options);
      for (const option of options) {
        if (!(option in asked.criteria)) throw defect(`${where}: ${option} is not an option of ${question}`);
      }
      return { rule: "choice_in", question, options, reason };
    }
    case "probability_at_least":
      if (asked.type !== "noul") throw defect(`${where}: probability_at_least needs a noul question`);
      return { rule: "probability_at_least", question, threshold: str(`${where}.threshold`, raw.threshold), reason };
    case "confidence_below":
      if (asked.type === "noul") throw defect(`${where}: confidence_below needs a choice or score question`);
      return { rule: "confidence_below", question, threshold: str(`${where}.threshold`, raw.threshold), reason };
    default:
      throw defect(`${where}.rule ${JSON.stringify(raw.rule)} is not a known rule`);
  }
}

function parseStateField(where: string, raw: unknown): StateField {
  if (!isRecord(raw)) throw defect(`${where} must be a table`);
  const path = str(`${where}.path`, raw.path).split(".");
  const optional = raw.optional === true;
  if (raw.type === "string" || raw.type === "string_list") return { path, type: raw.type, optional };
  if (raw.type === "enum") return { path, type: "enum", values: strList(`${where}.values`, raw.values), optional };
  throw defect(`${where}.type ${JSON.stringify(raw.type)} is not a known field type`);
}

/** Build a set from its parsed set.toml and profiles.toml. */
export function buildSet(rawSet: unknown, rawProfiles: unknown): QuestionSet {
  if (!isRecord(rawSet)) throw defect("set.toml must be a table");
  const name = str("name", rawSet.name);
  const version = rawSet.version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw defect("version must be a positive integer");
  let questions: Questions;
  try {
    questions = validateQuestions(rawSet.questions);
  } catch (error) {
    throw defect(error instanceof Error ? error.message : String(error));
  }
  if (!Array.isArray(rawSet.escalate_when) || rawSet.escalate_when.length === 0) throw defect("escalate_when must list rules");
  const rules = rawSet.escalate_when.map((rule, i) => parseRule(`escalate_when[${i}]`, rule, questions));
  if (!Array.isArray(rawSet.state)) throw defect("state must list fields");
  const state = rawSet.state.map((field, i) => parseStateField(`state[${i}]`, field));
  if (rawSet.preprocess !== undefined) {
    throw defect("preprocess is not supported; the caller prepares state before calling decide");
  }
  if (rawSet.failure_policy !== "escalate" && rawSet.failure_policy !== "proceed") {
    throw defect("failure_policy must be escalate or proceed");
  }
  const needed = [...new Set(rules.flatMap((rule) => ("threshold" in rule ? [rule.threshold] : [])))];
  if (!isRecord(rawProfiles) || !isRecord(rawProfiles.provisional)) throw defect("profiles.toml needs [provisional]");
  const provisional: Profile = {
    id: "provisional",
    calibrated: false,
    thresholds: thresholds("provisional", rawProfiles.provisional, ["calibrated"]),
  };
  const calibrated = (Array.isArray(rawProfiles.calibrated) ? rawProfiles.calibrated : []).map((raw: unknown, i) => {
    const where = `calibrated[${i}]`;
    if (!isRecord(raw)) throw defect(`${where} must be a table`);
    const provider = str(`${where}.provider`, raw.provider);
    const model = str(`${where}.model`, raw.model);
    const setDigest = str(`${where}.set_digest`, raw.set_digest);
    return {
      id: `${provider}/${model}@${setDigest.slice(0, 12)}`,
      calibrated: true,
      provider,
      model,
      setDigest,
      thresholds: thresholds(where, raw, ["provider", "model", "set_digest", "calibrated", "report"]),
    };
  });
  for (const profile of [provisional, ...calibrated]) {
    for (const key of needed) {
      if (!Object.hasOwn(profile.thresholds, key)) throw defect(`profile ${profile.id} lacks threshold ${key}`);
    }
  }
  return {
    name,
    version,
    description: str("description", rawSet.description),
    // Thresholds live in profiles.toml, so calibration never changes the digest.
    digest: sha256Hex(canonicalJson(rawSet)),
    guardsWrites: rawSet.guards_writes === true,
    failurePolicy: rawSet.failure_policy,
    state,
    questions,
    rules,
    provisional,
    calibrated,
  };
}

/** Names used for the two set sources in error messages. */
export type SetSourceLabels = { readonly set: string; readonly profiles: string };

export const DEFAULT_SET_LABELS: SetSourceLabels = { set: "set.toml", profiles: "profiles.toml" };

/** Parse one TOML source of a set; a syntax error is invalid input naming the source. */
export function parseSetSource(text: string, label: string): unknown {
  try {
    return parseToml(text);
  } catch (error) {
    throw new DecideError("invalid_input", `${label} is not valid TOML`, { cause: error });
  }
}

/**
 * Build a set from the text of set.toml and profiles.toml, with no filesystem
 * access. Errors name the sources by `labels` (file paths in the CLI).
 */
export function parseSetToml(setToml: string, profilesToml: string, labels: SetSourceLabels = DEFAULT_SET_LABELS): QuestionSet {
  const rawSet = parseSetSource(setToml, labels.set);
  const rawProfiles = parseSetSource(profilesToml, labels.profiles);
  try {
    return buildSet(rawSet, rawProfiles);
  } catch (error) {
    if (error instanceof DecideError) throw new DecideError(error.category, `${labels.set}: ${error.message}`, { cause: error });
    throw error;
  }
}

/** The calibrated profile for this provider and model, or the provisional one. */
export function profileFor(set: QuestionSet, provider: string, model: string): Profile {
  return (
    set.calibrated.find((p) => p.provider === provider && p.model === model && p.setDigest === set.digest) ??
    set.provisional
  );
}

function invalid(message: string): DecideError {
  return new DecideError("invalid_input", message);
}

function lookup(state: Record<string, unknown>, path: readonly string[]): unknown {
  let node: unknown = state;
  for (const segment of path) {
    if (!isRecord(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return node;
}

function checkKnownKeys(set: QuestionSet, node: Record<string, unknown>, prefix: readonly string[]): void {
  for (const [key, value] of Object.entries(node)) {
    const path = [...prefix, key];
    const declared = set.state.some((field) => field.path.join(".") === path.join("."));
    const parent = set.state.some((field) => field.path.length > path.length && path.every((s, i) => field.path[i] === s));
    if (declared) continue;
    if (parent && isRecord(value)) {
      checkKnownKeys(set, value, path);
      continue;
    }
    throw invalid(`state.${path.join(".")} is not a field of ${set.name}@${set.version}`);
  }
}

/** Validate state against the set's declared fields. */
export function validateSetState(set: QuestionSet, state: State): State {
  if (!isRecord(state)) throw invalid(`${set.name}@${set.version} needs state to be an object`);
  checkKnownKeys(set, state, []);
  for (const field of set.state) {
    const where = `state.${field.path.join(".")}`;
    const value = lookup(state, field.path);
    if (value === undefined) {
      if (field.optional) continue;
      throw invalid(`${where} is required by ${set.name}@${set.version}`);
    }
    switch (field.type) {
      case "string":
        if (typeof value !== "string" || value.trim() === "") throw invalid(`${where} must be a non-empty string`);
        break;
      case "string_list":
        if (!Array.isArray(value) || value.length === 0 || !value.every((v) => typeof v === "string" && v.trim() !== "")) {
          throw invalid(`${where} must be a non-empty array of non-empty strings`);
        }
        break;
      case "enum":
        if (typeof value !== "string" || !field.values.includes(value)) {
          throw invalid(`${where} must be one of ${field.values.join(", ")}`);
        }
        break;
    }
  }
  return state;
}

export type Escalation = { readonly question: string; readonly reason: string };

/** Apply the set's escalation rules to normalised answers. */
export function escalationsFor(set: QuestionSet, answers: Readonly<Record<string, Answer>>, profile: Profile): Escalation[] {
  const escalations: Escalation[] = [];
  for (const rule of set.rules) {
    const answer = answers[rule.question];
    if (answer === undefined) continue;
    let hit = false;
    let detail = "";
    switch (rule.rule) {
      case "choice_in":
        hit = answer.type === "choice" && rule.options.includes(answer.choice);
        detail = answer.type === "choice" ? `answer ${answer.choice}` : "";
        break;
      case "probability_at_least": {
        const tau = profile.thresholds[rule.threshold] as number;
        hit = answer.type === "noul" && answer.probability >= tau;
        detail = answer.type === "noul" ? `probability ${answer.probability} >= ${tau}` : "";
        break;
      }
      case "confidence_below": {
        const tau = profile.thresholds[rule.threshold] as number;
        hit = answer.type !== "noul" && answer.confidence_derived < tau;
        detail = answer.type !== "noul" ? `confidence ${answer.confidence_derived.toFixed(2)} < ${tau}` : "";
        break;
      }
    }
    if (hit) escalations.push({ question: rule.question, reason: `${rule.reason} (${detail})` });
  }
  return escalations;
}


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
export function ruleEvaluations(set: QuestionSet, answers: Readonly<Record<string, Answer>>, profile: Profile): RuleEvaluation[] {
  return set.rules.map(rule => {
    const answer = answers[rule.question];
    if (rule.rule === "choice_in") {
      const observed = answer?.type === "choice" ? answer.choice : null;
      return { question: rule.question, metric: "choice", operator: "in", observed, target: rule.options, matched: observed === null ? null : rule.options.includes(observed), reason: rule.reason };
    }
    const target = profile.thresholds[rule.threshold] as number;
    const probability = rule.rule === "probability_at_least";
    const observed = probability ? answer?.type === "noul" ? answer.probability : null : answer !== undefined && answer.type !== "noul" ? answer.confidence_derived : null;
    return { question: rule.question, metric: probability ? "probability" : "distribution_concentration", operator: probability ? ">=" : "<", observed, target, matched: observed === null ? null : probability ? observed >= target : observed < target, reason: rule.reason };
  });
}

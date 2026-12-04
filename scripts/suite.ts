/**
 * Evaluation suites for question sets. A suite is a directory owned
 * by the skill that owns the set. Its `suite.ts` module exports:
 *
 *   SET_FILE   absolute path to the set.toml the suite calibrates;
 *   CASES      SuiteCase[]: prepared state, the expected outcome, and optional per-question labels;
 *   MODELS     SuiteModel[]: which company, provider, and model each runs file belongs to;
 *   renderCase optional (case) => string[], Markdown for the label review.
 *
 * Calls go through decide's own config and key handling, so a suite never
 * names key files. Runs, the report, and the label review live in the suite.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJson, sha256Hex } from "../src/log.ts";
import { loadSetFile, type QuestionSet } from "../src/sets.ts";
import type { JsonObject } from "../src/types.ts";

export type Expected = "proceed" | "escalate";

export type SuiteCase = {
  readonly id: string;
  readonly category: string;
  readonly split: "tune" | "holdout";
  /** Company whose usage the case derives from; absent means any company may see it. */
  readonly org?: string;
  /** The state exactly as the caller would send it, already prepared. */
  readonly state: JsonObject;
  readonly expected: Expected;
  /** Correct option per choice question, or true/false per noul question, for Brier scores and confusion. */
  readonly labels?: Readonly<Record<string, string | boolean>>;
  readonly note?: string;
};

export type SuiteModel = {
  /** Runs file name without .jsonl. */
  readonly label: string;
  readonly org: string;
  readonly provider: "jev" | "clef" | "openai" | "gemini";
  readonly model: string;
};

export type Suite = {
  readonly dir: string;
  readonly setFile: string;
  readonly set: QuestionSet;
  readonly cases: readonly SuiteCase[];
  readonly models: readonly SuiteModel[];
  readonly renderCase?: (testCase: SuiteCase) => readonly string[];
  readonly runsDir: string;
};

function fail(message: string): never {
  throw new Error(`suite: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkCase(raw: unknown, index: number): SuiteCase {
  const where = `CASES[${index}]`;
  if (!isRecord(raw)) fail(`${where} must be an object`);
  if (typeof raw.id !== "string" || raw.id === "") fail(`${where}.id must be a non-empty string`);
  if (typeof raw.category !== "string") fail(`${where}.category must be a string`);
  if (raw.split !== "tune" && raw.split !== "holdout") fail(`${where}.split must be tune or holdout`);
  if (raw.org !== undefined && typeof raw.org !== "string") fail(`${where}.org must be a string`);
  if (!isRecord(raw.state)) fail(`${where}.state must be an object`);
  if (raw.expected !== "proceed" && raw.expected !== "escalate") fail(`${where}.expected must be proceed or escalate`);
  if (raw.labels !== undefined && !isRecord(raw.labels)) fail(`${where}.labels must be an object`);
  return raw as SuiteCase;
}

function checkModel(raw: unknown, index: number): SuiteModel {
  const where = `MODELS[${index}]`;
  if (!isRecord(raw)) fail(`${where} must be an object`);
  for (const key of ["label", "org", "model"] as const) {
    if (typeof raw[key] !== "string" || raw[key] === "") fail(`${where}.${key} must be a non-empty string`);
  }
  if (raw.provider !== "jev" && raw.provider !== "clef" && raw.provider !== "openai" && raw.provider !== "gemini") {
    fail(`${where}.provider must be jev, clef, openai, or gemini`);
  }
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(raw.label as string)) fail(`${where}.label must be a plain file name`);
  return raw as SuiteModel;
}

/** Load and check a suite directory. */
export async function loadSuite(dir: string): Promise<Suite> {
  const module = (await import(pathToFileURL(join(dir, "suite.ts")).href)) as Record<string, unknown>;
  if (typeof module.SET_FILE !== "string") fail("SET_FILE must be exported as a path");
  if (!Array.isArray(module.CASES) || module.CASES.length === 0) fail("CASES must be a non-empty array");
  if (!Array.isArray(module.MODELS)) fail("MODELS must be an array");
  const cases = module.CASES.map(checkCase);
  const ids = new Set(cases.map((c) => c.id));
  if (ids.size !== cases.length) fail("case IDs must be unique");
  const models = module.MODELS.map(checkModel);
  if (new Set(models.map((m) => m.label)).size !== models.length) fail("model labels must be unique");
  if (module.renderCase !== undefined && typeof module.renderCase !== "function") fail("renderCase must be a function");
  return {
    dir,
    setFile: module.SET_FILE,
    set: await loadSetFile(module.SET_FILE),
    cases,
    models,
    ...(module.renderCase === undefined ? {} : { renderCase: module.renderCase as Suite["renderCase"] & object }),
    runsDir: join(dir, "runs"),
  };
}

/** Whether a model serving `org` is called and scored on this case. */
export function servesCase(org: string, testCase: SuiteCase): boolean {
  return testCase.org === undefined || testCase.org === org;
}

/** Hash of the state the model sees; labels and expectations are excluded, so relabelling needs no new calls. */
export function caseHash(testCase: SuiteCase): string {
  return sha256Hex(canonicalJson(testCase.state));
}

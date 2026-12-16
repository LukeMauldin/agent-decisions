#!/usr/bin/env bun
import process from "node:process";
import { CONTRACT_VERSION, REQUEST_SCHEMA, exampleRequest, nativeRequestV2, parseNativeRequest, publicEnvelope } from "./contract.ts";
import { capabilities } from "./capabilities.ts";
import { compareWorkflows } from "./compare.ts";
import { parseArgs } from "node:util";
import { applyBindings, parseBind, type BindRecord } from "./bind.ts";
import { defaultConfigPath, loadConfig } from "./config.ts";
import {
  answeredEnvelope,
  unresolvedEnvelope,
  type Envelope,
  type EnvelopeContext,
} from "./envelope.ts";
import { DecideError, asDecideError, exitCodeFor } from "./errors.ts";
import { evaluate } from "./execute.ts";
import { runEvalFiles } from "./eval-files.ts";
import {
  canonicalJson,
  defaultStateDir,
  EXPECTED_OUTCOMES,
  fileRecorder,
  logEntryFor,
  sha256Hex,
  type ExpectedOutcome,
  type LogEntry,
  type Recorder,
} from "./log.ts";
import {
  configExtractRouter,
  configRouter,
  type ExtractRouteResolver,
  type Route,
  type RouteRequest,
  type RouteResolver,
  type ShadowRoute,
} from "./route.ts";
import {
  validateExtractForClairic,
  validateExtractRequest,
  type ExtractRequest,
} from "./providers/clairic.ts";
import { ruleEvaluations, escalationsFor, loadSetFile, profileFor, validateSetState, type QuestionSet } from "./sets.ts";
import type { NativeRequest } from "./types.ts";
import { parseRequestText, validateForProvider, validateRequest, validateSetBody } from "./validate.ts";
import { VERSION } from "./version.ts";

/** Upper bound on request input, as a memory guard rather than a provider limit. */
export const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
export const DEFAULT_DEADLINE_MS = 10_000;
const MAX_DEADLINE_MS = 600_000;

const USAGE = `Usage: decide <command> [options]

Commands:
  schema     Print the native request v2 JSON Schema
  example    Print a valid request (--type predicate|choice|score|extract|compare)
  validate   Offline schema and provider-bound checks (--request FILE [--provider NAME])
  capabilities  Show local adapter capabilities (--provider NAME)
  migrate    Convert a legacy native request to v2 (--request FILE)
  compare    Compare recorded binary judges/reviewer/cascades offline (--request FILE)
  eval       Evaluate one decision request and print a v2 JSON envelope
  eval-files Evaluate one template or set across multiple files in one process
  extract    Run typed extraction/estimation with Cloudflare Clairic
  route      Show which organization, provider, and model a call would use
  set-info   Validate a question set file and print its digest and profiles
  feedback   Record what a logged call should have returned (ground truth for re-tuning)
  version    Print the version

Routing options (eval, eval-files, extract, route):
  --org ORG           Organization to route to (restricted to configured organizations)
  --provider NAME     Provider override within the routed organization
  --model ID          Model override
  --config FILE       Config file (default: $DECIDE_CONFIG or ~/.config/agent-decisions/config.toml)

eval-files options:
  --request FILE      Template JSON (optional when --set-file is given)
  --set-file FILE     Apply this question set to every file
  --bind PATH=FILE    Shared static file binding (repeatable)
  --bind-field PATH   State dot-path receiving each file's UTF-8 text (default: file.text)
  --path-field PATH   Optional state dot-path receiving each file's path
  --root DIR          Root directory for --include globs (skips symlinks, .git, node_modules)
  --include GLOB      Glob pattern under --root (repeatable)
  --concurrency N     Max in-flight requests (1-16, default 4)
  --max-file-bytes N  Skip files larger than N bytes (default 262144)
  --deadline-ms N     Per-file deadline in ms (default ${DEFAULT_DEADLINE_MS})
  --dry-run           Validate and route every file without calling a provider
  FILE ...            Explicit file paths to evaluate

extract options:
  --request FILE      Read the extract request from FILE instead of stdin
  --state-file FILE   Load UTF-8 state text from FILE instead of inline state
  --deadline-ms N     Abort after N ms (default ${DEFAULT_DEADLINE_MS})
  --dry-run           Validate and route without calling Clairic

feedback options:
  --id DECISION_ID    The decision_id from the eval envelope
  --expected proceed|escalate   What the call should have returned
  --note TEXT         Optional short note; never include personal data
  --org ORG           Optional check that the logged decision belongs to ORG
  --question ID --label JSON --source TEXT --request-sha256 HASH
                      Record a per-question label (instead of --expected)
                      Label is boolean, option string, Score index, or null for unknown

eval options:
  --set-file FILE     Ask the questions of this set file (profiles.toml beside it); the request is then {"state": ...}
  --request FILE      Read the request from FILE instead of stdin
  --bind PATH=FILE    Set state.PATH to FILE's UTF-8 text (repeatable)
  --deadline-ms N     Abort after N ms (default ${DEFAULT_DEADLINE_MS})
  --capture           Also store the full request and response for evaluation
  --dry-run           Validate and route without calling a provider
`;

export type CliDeps = {
  readonly readStdin: () => Promise<Uint8Array>;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly write: (text: string) => void;
  readonly writeError: (text: string) => void;
  /** Build the resolver for a config path (undefined means the default). */
  readonly loadRouter: (configPath: string | undefined) => Promise<RouteResolver>;
  readonly loadExtractRouter?: (configPath: string | undefined) => Promise<ExtractRouteResolver>;
  readonly recorder: Recorder;
  /** Monotonic milliseconds, for timing. */
  readonly now: () => number;
  /** Wall-clock time, for logs. */
  readonly clock: () => Date;
  /** A new decision ID (UUIDv7, so IDs sort by time). */
  readonly newId: () => string;
  readonly cwd: string;
};

const ROUTING_OPTIONS = {
  org: { type: "string" },
  provider: { type: "string" },
  model: { type: "string" },
  config: { type: "string" },
} as const;

type RoutingOptions = {
  readonly org?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly config?: string;
};

type EvalOptions = RoutingOptions & {
  readonly setFile?: string;
  readonly request?: string;
  readonly binds: readonly string[];
  readonly deadlineMs: number;
  readonly capture: boolean;
  readonly dryRun: boolean;
};

function optional<K extends string, V>(key: K, value: V | undefined): { [P in K]?: V } {
  return (value === undefined ? {} : { [key]: value }) as { [P in K]?: V };
}

function routingFrom(values: Record<string, unknown>): RoutingOptions {
  return {
    ...optional("org", values.org as string | undefined),
    ...optional("provider", values.provider as string | undefined),
    ...optional("model", values.model as string | undefined),
    ...optional("config", values.config as string | undefined),
  };
}

/** Map argument-parsing failures to invalid input. */
function strictly<T>(parseFn: () => T): T {
  try {
    return parseFn();
  } catch (error) {
    throw new DecideError("invalid_input", error instanceof Error ? error.message : String(error));
  }
}

function parseEvalOptions(argv: readonly string[]): EvalOptions {
  const { values } = strictly(() =>
    parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        ...ROUTING_OPTIONS,
        "set-file": { type: "string" },
        request: { type: "string" },
        bind: { type: "string", multiple: true },
        "deadline-ms": { type: "string" },
        capture: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
    }),
  );
  let deadlineMs = DEFAULT_DEADLINE_MS;
  if (values["deadline-ms"] !== undefined) {
    deadlineMs = Number(values["deadline-ms"]);
    if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_DEADLINE_MS) {
      throw new DecideError("invalid_input", `--deadline-ms must be an integer from 1 to ${MAX_DEADLINE_MS}`);
    }
  }
  return {
    ...routingFrom(values),
    ...optional("setFile", values["set-file"] as string | undefined),
    ...optional("request", values.request as string | undefined),
    binds: (values.bind as string[] | undefined) ?? [],
    deadlineMs,
    capture: values.capture === true,
    dryRun: values["dry-run"] === true,
  };
}

function routeRequest(options: RoutingOptions, cwd: string): RouteRequest {
  return {
    cwd,
    ...optional("org", options.org),
    ...optional("provider", options.provider),
    ...optional("model", options.model),
  };
}

function decodeRequest(bytes: Uint8Array): string {
  if (bytes.byteLength > MAX_REQUEST_BYTES) {
    throw new DecideError("invalid_input", `request exceeds ${MAX_REQUEST_BYTES} bytes`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new DecideError("invalid_input", "request is not valid UTF-8", { cause: error });
  }
}

/** Read a UTF-8 text file through the injected file reader. */
function textReader(deps: CliDeps): (path: string) => Promise<string> {
  return async (path) => new TextDecoder("utf-8", { fatal: true }).decode(await deps.readFile(path));
}

async function readRequestBytes(file: string | undefined, deps: CliDeps): Promise<Uint8Array> {
  try {
    return file === undefined ? await deps.readStdin() : await deps.readFile(file);
  } catch (error) {
    throw new DecideError("invalid_input", `cannot read request from ${file ?? "stdin"}`, { cause: error });
  }
}

/** Mutable context filled in as the call progresses, so failures report what was known. */
type Progress = {
  readonly decisionId: string;
  route: Route | null;
  bindings: readonly BindRecord[];
  warnings: string[];
  request: NativeRequest | null;
  set: QuestionSet | null;
  capture: boolean;
  /** Shadow evaluations still running; logged with role "shadow", never returned. */
  shadowRuns: Promise<Envelope>[];
};

/** Add a set's outcome, shadow flag, and escalations to an answered envelope. */
function withSetOutcome(answered: Envelope, set: QuestionSet, providerName: string, model: string): Envelope {
  const profile = profileFor(set, providerName, model);
  const escalations = escalationsFor(set, answered.answers, profile);
  return {
    ...answered,
    outcome: escalations.length > 0 ? "escalate" : "proceed",
    // Uncalibrated profiles run in shadow mode.
    shadow: !profile.calibrated,
    set: setInfo(set),
    threshold_profile: { id: profile.id, calibrated: profile.calibrated },
    escalations,
    rule_evaluations: ruleEvaluations(set, answered.answers, profile),
  };
}

/** Run one shadow provider on the same request. Its failures stay inside its own envelope. */
async function shadowRun(
  decisionId: string,
  shadow: ShadowRoute,
  org: string,
  set: QuestionSet,
  request: NativeRequest,
  bindings: readonly BindRecord[],
  deadlineMs: number,
  now: () => number,
): Promise<Envelope> {
  const started = now();
  const context = (model: string): EnvelopeContext => ({
    decisionId,
    org,
    provider: shadow.name,
    model,
    bindings,
    warnings: [],
    timingMs: Math.round(now() - started),
  });
  try {
    const provider = await shadow.create();
    const result = await evaluate(request, provider, { model: shadow.model, deadlineMs });
    return withSetOutcome(answeredEnvelope(context(result.model), result.answers, result.usage), set, shadow.name, result.model);
  } catch (thrown) {
    return { ...unresolvedEnvelope(context(shadow.model), asDecideError(thrown)), set: setInfo(set) };
  }
}

function setInfo(set: QuestionSet | null): Envelope["set"] {
  return set === null ? null : { name: set.name, version: set.version, digest: set.digest };
}

function contextOf(progress: Progress, started: number, now: () => number): EnvelopeContext {
  return {
    decisionId: progress.decisionId,
    org: progress.route?.org ?? null,
    provider: progress.route?.provider.name ?? null,
    model: progress.route?.model ?? null,
    bindings: progress.bindings,
    warnings: progress.warnings,
    timingMs: Math.round(now() - started),
  };
}

async function judge(argv: readonly string[], deps: CliDeps, progress: Progress, started: number): Promise<Envelope> {
  const options = parseEvalOptions(argv);
  progress.capture = options.capture;
  const raw = parseRequestText(decodeRequest(await readRequestBytes(options.request, deps)));
  const binds = options.binds.map(parseBind);
  let body = raw;
  if (binds.length > 0) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new DecideError("invalid_input", "request must be a JSON object");
    }
    const bound = await applyBindings((raw as Record<string, unknown>).state, binds, deps.readFile);
    progress.bindings = bound.records;
    body = { ...(raw as Record<string, unknown>), state: bound.state };
  }
  let request: NativeRequest;
  if (options.setFile !== undefined) {
    const set = await loadSetFile(options.setFile, textReader(deps));
    progress.set = set;
    request = { kind: "native", state: validateSetState(set, validateSetBody(body)), questions: set.questions };
  } else {
    request = parseNativeRequest(body);
  }
  progress.request = request;
  const resolve = await deps.loadRouter(options.config);
  const route = await resolve(routeRequest(options, deps.cwd));
  progress.route = route;
  if (options.dryRun) {
    validateForProvider(request, route.provider.name, route.provider.limits);
    progress.warnings.push("dry_run: no provider call was made");
    return { ...answeredEnvelope(contextOf(progress, started, deps.now), {}, null), set: setInfo(progress.set),
      validation: { checked: ["request_schema", "set_state_if_applicable", "bindings", "configured_route", "documented_provider_bounds"], not_checked: ["provider_acceptance", "authentication_validity", "model_availability", "semantic_correctness", "undocumented_limits"] } };
  }
  const set = progress.set;
  if (set !== null) {
    // Shadows start alongside the primary call, so they add no latency unless slower.
    progress.shadowRuns = (route.shadows ?? []).map((shadow) =>
      shadowRun(progress.decisionId, shadow, route.org, set, request, progress.bindings, options.deadlineMs, deps.now),
    );
  }
  const result = await evaluate(request, route.provider, { model: route.model, deadlineMs: options.deadlineMs });
  const answered = answeredEnvelope(
    { ...contextOf(progress, started, deps.now), model: result.model },
    result.answers,
    result.usage,
  );
  return set === null ? answered : withSetOutcome(answered, set, route.provider.name, result.model);
}

function requestDigest(request: NativeRequest | null): string | null {
  return request === null ? null : sha256Hex(canonicalJson({ state: request.state, questions: request.questions }));
}

/** Logging never changes the judgment; a failure only adds a warning. */
async function record(envelope: Envelope, progress: Progress, deps: CliDeps): Promise<Envelope> {
  const warnings = [...envelope.warnings];
  const now = deps.clock();
  try {
    await deps.recorder.log(logEntryFor(envelope, requestDigest(progress.request), now));
  } catch (error) {
    warnings.push(`log_unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const shadow of await Promise.all(progress.shadowRuns)) {
    try {
      await deps.recorder.log(logEntryFor(shadow, requestDigest(progress.request), now, "shadow"));
    } catch (error) {
      warnings.push(`shadow_log_unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (progress.capture && progress.request !== null) {
    try {
      const path = await deps.recorder.capture(
        envelope.org,
        { request: { state: progress.request.state, questions: progress.request.questions }, envelope },
        now,
      );
      deps.writeError(`decide: captured to ${path}\n`);
    } catch (error) {
      warnings.push(`capture_unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return warnings.length === envelope.warnings.length ? envelope : { ...envelope, warnings };
}

async function runEval(argv: readonly string[], deps: CliDeps): Promise<{ envelope: Envelope; code: number }> {
  const started = deps.now();
  const progress: Progress = {
    decisionId: deps.newId(),
    route: null,
    bindings: [],
    warnings: [],
    request: null,
    set: null,
    capture: false,
    shadowRuns: [],
  };
  let envelope: Envelope;
  let code = 0;
  try {
    envelope = await judge(argv, deps, progress, started);
  } catch (thrown) {
    const error = asDecideError(thrown);
    envelope = { ...unresolvedEnvelope(contextOf(progress, started, deps.now), error), set: setInfo(progress.set) };
    code = exitCodeFor(error.category);
  }
  return { envelope: await record({ ...envelope, request_sha256: requestDigest(progress.request) }, progress, deps), code };
}

const DECISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function runFeedback(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const { values } = strictly(() =>
      parseArgs({
        args: [...argv],
        allowPositionals: false,
        strict: true,
        options: {
          id: { type: "string" },
          org: { type: "string" },
          expected: { type: "string" },
          note: { type: "string" },
          question: { type: "string" },
          label: { type: "string" },
          source: { type: "string" },
          "request-sha256": { type: "string" },
        },
      }),
    );
    const id = values.id;
    if (id === undefined || !DECISION_ID.test(id)) {
      throw new DecideError("invalid_input", "--id must be the decision_id from an eval envelope");
    }
    if (values.org !== undefined && values.org.trim() === "") {
      throw new DecideError("invalid_input", "--org must be a non-empty string when supplied");
    }
    if (
      values.question !== undefined ||
      values.label !== undefined ||
      values.source !== undefined ||
      values["request-sha256"] !== undefined
    ) {
      if (values.expected !== undefined || values.note !== undefined)
        throw new DecideError(
          "invalid_input",
          "question labels and outcome feedback are separate; omit --expected and --note",
        );
      if (
        !values.question ||
        values.label === undefined ||
        !values.source?.trim() ||
        values.source.length > 200 ||
        !/^[a-f0-9]{64}$/.test(values["request-sha256"] ?? "")
      )
        throw new DecideError(
          "invalid_input",
          "question feedback needs --question, --label JSON, --source (1–200 characters), and --request-sha256",
        );
      const lookup = deps.recorder.lookupDecision;
      const write = deps.recorder.questionFeedback;
      if (!lookup || !write) throw new DecideError("internal", "recorder does not support question feedback");
      const records = await lookup(id);
      const primaries = records.filter((r) => r.role === "primary");
      if (primaries.length !== 1 || primaries[0]?.org === null)
        throw new DecideError("policy", "expected exactly one recorded primary decision");
      const record = primaries[0] as LogEntry;
      if (values.org !== undefined && values.org !== record.org) {
        throw new DecideError("policy", `decision_id ${id} is logged under "${record.org}", not --org "${values.org}"`);
      }
      if (record.request_sha256 !== values["request-sha256"])
        throw new DecideError("invalid_input", "request digest does not match the recorded packet");
      const answer = Object.hasOwn(record.answers, values.question) ? record.answers[values.question] : undefined;
      if (answer === undefined)
        throw new DecideError("invalid_input", "question has no recorded answer; cannot validate its label domain");
      const label = parseRequestText(values.label);
      const valid =
        label === null ||
        (answer.type === "noul"
          ? typeof label === "boolean"
          : answer.type === "choice"
            ? typeof label === "string" && Object.hasOwn(answer.probabilities, label)
            : typeof label === "number" && Number.isInteger(label) && Object.hasOwn(answer.legend, String(label)));
      if (!valid)
        throw new DecideError(
          "invalid_input",
          "label must match the recorded question's answer domain, or null for unknown",
        );
      const entry = {
        schema_version: 2 as const,
        ts: deps.clock().toISOString(),
        org: record.org as string,
        decision_id: id,
        request_sha256: record.request_sha256 as string,
        question: values.question,
        label: label as boolean | string | number | null,
        source: values.source,
      };
      await write(entry);
      deps.write(`${JSON.stringify({ recorded: entry })}\n`);
      return 0;
    }
    const expected = values.expected;
    if (!(EXPECTED_OUTCOMES as readonly string[]).includes(expected ?? "")) {
      throw new DecideError("invalid_input", `--expected must be one of ${EXPECTED_OUTCOMES.join(", ")}`);
    }
    // The company comes from the log, so feedback always lands beside the call it judges.
    const orgs = await deps.recorder.orgsForDecision(id);
    if (orgs.length !== 1) {
      throw new DecideError(
        "policy",
        orgs.length === 0
          ? `no logged decide call has decision_id ${id}`
          : `decision_id ${id} is logged by several companies (${orgs.join(", ")})`,
      );
    }
    if (values.org !== undefined && values.org !== orgs[0]) {
      throw new DecideError("policy", `decision_id ${id} is logged under "${orgs[0]}", not --org "${values.org}"`);
    }
    const entry = {
      ts: deps.clock().toISOString(),
      org: orgs[0] as string,
      decision_id: id,
      expected: expected as ExpectedOutcome,
      ...(values.note === undefined ? {} : { note: values.note.slice(0, 200) }),
    };
    await deps.recorder.feedback(entry);
    deps.write(`${JSON.stringify({ recorded: entry })}\n`);
    return 0;
  } catch (thrown) {
    const error = asDecideError(thrown);
    deps.write(`${JSON.stringify({ error: { category: error.category, message: error.message } })}\n`);
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
}

async function runExtract(argv: readonly string[], deps: CliDeps): Promise<number> {
  const started = deps.now();
  const decisionId = deps.newId();
  let org: string | null = null;
  let model: string | null = null;
  let requestSha: string | null = null;
  try {
    const { values } = strictly(() =>
      parseArgs({
        args: [...argv],
        allowPositionals: false,
        strict: true,
        options: {
          ...ROUTING_OPTIONS,
          request: { type: "string" },
          "state-file": { type: "string" },
          "deadline-ms": { type: "string" },
          "dry-run": { type: "boolean", default: false },
        },
      }),
    );
    let deadlineMs = DEFAULT_DEADLINE_MS;
    if (values["deadline-ms"] !== undefined) {
      deadlineMs = Number(values["deadline-ms"]);
      if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_DEADLINE_MS) {
        throw new DecideError("invalid_input", `--deadline-ms must be an integer from 1 to ${MAX_DEADLINE_MS}`);
      }
    }
    const raw = parseRequestText(decodeRequest(await readRequestBytes(values.request as string | undefined, deps)));
    let body = raw;
    if (values["state-file"] !== undefined) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new DecideError("invalid_input", "extract request must be a JSON object");
      }
      const statePath = values["state-file"] as string;
      let stateBytes: Uint8Array;
      try {
        stateBytes = await deps.readFile(statePath);
      } catch (error) {
        throw new DecideError("invalid_input", `cannot read --state-file ${statePath}`, { cause: error });
      }
      if (stateBytes.byteLength > MAX_REQUEST_BYTES) {
        throw new DecideError("invalid_input", `--state-file exceeds ${MAX_REQUEST_BYTES} bytes`);
      }
      let stateText: string;
      try {
        stateText = new TextDecoder("utf-8", { fatal: true }).decode(stateBytes);
      } catch (error) {
        throw new DecideError("invalid_input", `--state-file ${statePath} is not valid UTF-8`, { cause: error });
      }
      body = { ...(raw as Record<string, unknown>), state: stateText };
    }
    const request: ExtractRequest = validateExtractRequest(body);
    requestSha = sha256Hex(
      canonicalJson({
        state: request.state,
        fields: request.fields,
        ...(request.reference_date === undefined ? {} : { reference_date: request.reference_date }),
        ...(request.options === undefined ? {} : { options: request.options }),
      }),
    );
    const loadExtract = deps.loadExtractRouter;
    if (loadExtract === undefined) {
      throw new DecideError("policy", "extract routing is not configured; no provider is available");
    }
    const options = routingFrom(values);
    const resolve = await loadExtract(options.config);
    const route = await resolve(routeRequest(options, deps.cwd));
    org = route.org;
    model = route.model;
    validateExtractForClairic(request);
    if (values["dry-run"] === true) {
      deps.write(
        `${JSON.stringify({
          schema_version: CONTRACT_VERSION,
          kind: "extract",
          decision_id: decisionId,
          org,
          provider: "clairic",
          model,
          status: "answered",
          answers: {},
          truncated: false,
          usage: null,
          warnings: ["dry_run: no provider call was made"],
          request_sha256: requestSha,
          timing_ms: Math.round(deps.now() - started),
          error: null,
          validation: {
            checked: ["extract_schema", "configured_route", "conservative_input_budget"],
            not_checked: ["provider_acceptance", "authentication_validity", "model_availability", "semantic_correctness"],
          },
        })}\n`,
      );
      return 0;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new DecideError("deadline", `no answer within ${deadlineMs} ms`, { outcomeUnknown: true }));
      }, deadlineMs);
    });
    let result;
    try {
      result = await Promise.race([
        route.client.extract(request, { model: route.model, signal: controller.signal }),
        deadline,
      ]);
    } finally {
      clearTimeout(timer);
    }
    deps.write(
      `${JSON.stringify({
        schema_version: CONTRACT_VERSION,
        kind: "extract",
        decision_id: decisionId,
        org,
        provider: "clairic",
        model: result.model,
        status: "answered",
        answers: result.answers,
        truncated: result.truncated,
        usage: result.usage,
        warnings: result.warnings,
        request_sha256: requestSha,
        timing_ms: Math.round(deps.now() - started),
        error: null,
      })}\n`,
    );
    return 0;
  } catch (thrown) {
    const error = asDecideError(thrown);
    deps.write(
      `${JSON.stringify({
        schema_version: CONTRACT_VERSION,
        kind: "extract",
        decision_id: decisionId,
        org,
        provider: org === null ? null : "clairic",
        model,
        status: "unresolved",
        answers: {},
        truncated: false,
        usage: null,
        warnings: [],
        request_sha256: requestSha,
        timing_ms: Math.round(deps.now() - started),
        error: { category: error.category, message: error.message, outcome_unknown: error.outcomeUnknown },
      })}\n`,
    );
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
}

async function runRoute(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const { values } = strictly(() =>
      parseArgs({ args: [...argv], allowPositionals: false, strict: true, options: ROUTING_OPTIONS }),
    );
    const options = routingFrom(values);
    if (options.provider === "clairic") {
      if (deps.loadExtractRouter === undefined) {
        throw new DecideError("policy", "extract routing is not configured; no provider is available");
      }
      const resolve = await deps.loadExtractRouter(options.config);
      const route = await resolve(routeRequest(options, deps.cwd));
      deps.write(
        `${JSON.stringify({ org: route.org, provider: "clairic", model: route.model, reason: route.reason, kind: "extract" })}\n`,
      );
      return 0;
    }
    const resolve = await deps.loadRouter(options.config);
    const route = await resolve(routeRequest(options, deps.cwd));
    deps.write(
      `${JSON.stringify({ org: route.org, provider: route.provider.name, model: route.model, reason: route.reason })}\n`,
    );
    return 0;
  } catch (thrown) {
    const error = asDecideError(thrown);
    deps.write(`${JSON.stringify({ error: { category: error.category, message: error.message } })}\n`);
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
}

async function runSetInfo(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const { values } = strictly(() =>
      parseArgs({ args: [...argv], allowPositionals: false, strict: true, options: { "set-file": { type: "string" } } }),
    );
    const file = values["set-file"];
    if (file === undefined) throw new DecideError("invalid_input", "--set-file is required");
    const set = await loadSetFile(file, textReader(deps));
    deps.write(
      `${JSON.stringify({
        set: `${set.name}@${set.version}`,
        digest: set.digest,
        description: set.description,
        guards_writes: set.guardsWrites,
        failure_policy: set.failurePolicy,
        questions: Object.keys(set.questions),
        provisional_thresholds: set.provisional.thresholds,
        calibrated_profiles: set.calibrated.map((p) => ({ id: p.id, current: p.setDigest === set.digest })),
      })}\n`,
    );
    return 0;
  } catch (thrown) {
    const error = asDecideError(thrown);
    deps.write(`${JSON.stringify({ error: { category: error.category, message: error.message } })}\n`);
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
}

async function runOffline(command: string, argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const options: Record<string, { type: "string" }> = {};
    const allowed =
      command === "schema"
        ? []
        : command === "example"
          ? ["type"]
          : command === "capabilities"
            ? ["provider"]
            : command === "validate"
              ? ["request", "provider", "set-file"]
              : ["request"];
    for (const key of allowed) options[key] = { type: "string" };
    const { values } = strictly(() => parseArgs({ args: [...argv], allowPositionals: false, strict: true, options }));
    let output: unknown;
    if (command === "schema") output = REQUEST_SCHEMA;
    else if (command === "example") output = exampleRequest((values.type as string) ?? "predicate");
    else if (command === "capabilities") output = capabilities(values.provider as string);
    else {
      const raw = parseRequestText(decodeRequest(await readRequestBytes(values.request as string | undefined, deps)));
      if (command === "compare") output = compareWorkflows(raw);
      else if (command === "migrate") output = nativeRequestV2(validateRequest(raw));
      else {
        const isExtract =
          values.provider === "clairic" ||
          (values["set-file"] === undefined &&
            typeof raw === "object" &&
            raw !== null &&
            !Array.isArray(raw) &&
            "fields" in raw &&
            !("questions" in raw));
        if (isExtract) {
          if (values["set-file"] !== undefined) {
            throw new DecideError("invalid_input", "--set-file cannot be combined with extract validation (--provider clairic)");
          }
          if (values.provider !== undefined && values.provider !== "clairic") {
            throw new DecideError("invalid_input", "extract requests validate only against --provider clairic");
          }
          const request = validateExtractRequest(raw);
          validateExtractForClairic(request);
          output = {
            schema_version: CONTRACT_VERSION,
            kind: "extract",
            valid: true,
            provider: "clairic",
            set: null,
            checked: ["extract_schema", "conservative_input_budget"],
            not_checked: [
              "routing",
              "credentials",
              "model_availability",
              "provider_acceptance",
              "semantic_correctness",
              "undocumented_limits",
            ],
          };
        } else {
          const set =
            values["set-file"] === undefined ? null : await loadSetFile(values["set-file"] as string, textReader(deps));
          const request =
            set === null
              ? parseNativeRequest(raw)
              : { kind: "native" as const, state: validateSetState(set, validateSetBody(raw)), questions: set.questions };
          const caps = values.provider === undefined ? null : capabilities(values.provider as string);
          if (caps && caps.kind === "eval") validateForProvider(request, caps.provider, caps.limits);
          output = {
            schema_version: CONTRACT_VERSION,
            valid: true,
            provider: caps?.provider ?? null,
            set: setInfo(set),
            checked: ["request_schema", ...(set ? ["set_state"] : []), ...(caps ? ["documented_provider_bounds"] : [])],
            not_checked: [
              "routing",
              "credentials",
              "model_availability",
              "provider_acceptance",
              "semantic_correctness",
              "undocumented_limits",
              ...(caps ? [] : ["provider_bounds"]),
            ],
          };
        }
      }
    }
    deps.write(`${JSON.stringify(output)}\n`);
    return 0;
  } catch (thrown) {
    const error = asDecideError(thrown);
    deps.write(`${JSON.stringify({ error: { category: error.category, message: error.message } })}\n`);
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
}

function hasHelpFlag(args: readonly string[]): boolean {
  const booleanFlags = new Set(["--dry-run", "--capture"]);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--") return false;
    if (arg === "--help" || arg === "-h") return true;
    if (arg.startsWith("--") && !arg.includes("=") && !booleanFlags.has(arg)) {
      i += 1;
    }
  }
  return false;
}

export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  const [command, ...rest] = argv;
  const knownCommands = new Set([
    "eval",
    "eval-files",
    "extract",
    "schema",
    "example",
    "validate",
    "capabilities",
    "migrate",
    "compare",
    "route",
    "feedback",
    "set-info",
    "version",
  ]);
  if (command !== undefined && knownCommands.has(command) && hasHelpFlag(rest)) {
    deps.write(USAGE);
    return 0;
  }
  switch (command) {
    case "eval": {
      const { envelope, code } = await runEval(rest, deps);
      deps.write(`${JSON.stringify(publicEnvelope(envelope))}\n`);
      if (envelope.error !== null) {
        deps.writeError(`decide: ${envelope.error.category}: ${envelope.error.message}\n`);
      }
      return code;
    }
    case "schema":
    case "example":
    case "validate":
    case "capabilities":
    case "migrate":
    case "compare":
      return runOffline(command, rest, deps);
    case "eval-files":
      return runEvalFiles(rest, deps);
    case "extract":
      return runExtract(rest, deps);
    case "route":
      return runRoute(rest, deps);
    case "feedback":
      return runFeedback(rest, deps);
    case "set-info":
      return runSetInfo(rest, deps);
    case "version":
    case "--version":
      deps.write(`${JSON.stringify({ name: "decide", version: VERSION })}\n`);
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      deps.write(USAGE);
      return 0;
    default:
      deps.writeError(`decide: unknown command "${command}"\n\n${USAGE}`);
      return exitCodeFor("invalid_input");
  }
}

export function defaultDeps(): CliDeps {
  return {
    readStdin: () => Bun.stdin.bytes(),
    readFile: (path) => Bun.file(path).bytes(),
    write: (text) => {
      process.stdout.write(text);
    },
    writeError: (text) => {
      process.stderr.write(text);
    },
    loadRouter: async (configPath) =>
      configRouter(await loadConfig(configPath ?? process.env.DECIDE_CONFIG ?? defaultConfigPath())),
    loadExtractRouter: async (configPath) =>
      configExtractRouter(await loadConfig(configPath ?? process.env.DECIDE_CONFIG ?? defaultConfigPath())),
    recorder: fileRecorder(defaultStateDir()),
    now: () => performance.now(),
    clock: () => new Date(),
    newId: () => Bun.randomUUIDv7(),
    cwd: process.cwd(),
  };
}

if (import.meta.main) {
  main(process.argv.slice(2), defaultDeps()).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`decide: internal: ${String(error)}\n`);
      process.exitCode = exitCodeFor("internal");
    },
  );
}

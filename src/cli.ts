#!/usr/bin/env bun
import process from "node:process";
import { CONTRACT_VERSION, REQUEST_SCHEMA, exampleRequest, nativeRequestV2, parseNativeRequest, publicEnvelope } from "./contract.ts";
import { capabilities } from "./capabilities.ts";
import { compareWorkflows } from "./compare.ts";
import { parseArgs } from "node:util";
import { login, logout, status as authStatus, type AuthDeps, type RemoteOrg } from "./auth.ts";
import { applyBindings, parseBind, type BindRecord } from "./bind.ts";
import { defaultConfigPath, isRemoteOrg, orgNamed, type Config, type RemoteOrgConfig } from "./config.ts";
import { loadConfig } from "./config-file.ts";
import { unresolvedEnvelope, type Envelope } from "./envelope.ts";
import { DecideError, asDecideError, exitCodeFor } from "./errors.ts";
import { runEvalFiles } from "./eval-files.ts";
import { defaultStateDir, fileRecorder } from "./file-recorder.ts";
import { EXPECTED_OUTCOMES, logEntryFor, type ExpectedOutcome, type LogEntry, type Recorder } from "./log.ts";
import {
  RemoteClient,
  checkRemoteDeadline,
  checkRemoteTextFields,
  remoteDryRunRoute,
  remoteTarget,
  resolveRemoteOrg,
  restoreRemoteBindings,
  type RemoteDeps,
  type ResolvedRemote,
  type RemoteFeedbackBody,
} from "./remote.ts";
import {
  configExtractRouter,
  configRouter,
  resolveOrg,
  type ExtractRouteResolver,
  type RouteRequest,
  type RouteResolver,
} from "./route.ts";
import { isClairicModel, validateExtractForClairic, validateExtractRequest, type ClairicClient } from "./providers/clairic.ts";
import {
  evalPacket,
  extractPacket,
  extractRequestDigest,
  requestDigest,
  restoreBindingFiles,
  setInfo,
  unresolvedExtractEnvelope,
  type EvalPacketResult,
  type ExtractEnvelope,
} from "./service.ts";
import { loadSetFile, readSetSources, type SetSources } from "./set-file.ts";
import { validateSetState } from "./sets.ts";
import { randomUUIDv7 } from "./uuid.ts";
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
  auth       Sign in to a remote organization: auth login|status|logout --org ORG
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
  --config FILE       Config file, to find whether the decision's organization is remote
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

auth options:
  login               Sign in through the browser (OAuth 2.1 authorization code + PKCE);
                      needs an interactive terminal
  status              Print the stored sign-in's metadata as JSON (never token values)
  logout              Revoke the refresh token when supported and delete the token file
  --org ORG           Remote organization (or the one matching the working directory)
  --config FILE       Config file

Remote organizations (mode = "remote" in config):
  eval, eval-files, extract, route, and feedback call the organization's url
  with the token from "decide auth login". Files, --bind, --set-file, and
  --state-file are read locally. --dry-run sends no evidence: it needs the
  network only for GET /v2/route when neither --provider/--model nor the route
  cached at login names the target. --capture is refused, and --deadline-ms
  must be at most 90000. A missing or rejected sign-in exits 3.
`;

export type CliDeps = {
  readonly readStdin: () => Promise<Uint8Array>;
  readonly readFile: (path: string) => Promise<Uint8Array>;
  readonly write: (text: string) => void;
  readonly writeError: (text: string) => void;
  /** Build the resolver for a config path (undefined means the default). */
  readonly loadRouter: (configPath: string | undefined) => Promise<RouteResolver>;
  readonly loadExtractRouter?: (configPath: string | undefined) => Promise<ExtractRouteResolver>;
  /**
   * Load the config for a path (undefined means the default), to detect
   * remote organizations. Without it every organization is treated as local.
   */
  readonly loadConfig?: (configPath: string | undefined) => Promise<Config>;
  /** HTTP and auth effects for remote organizations and `decide auth`. */
  readonly remote?: RemoteDeps & {
    /** Whether `decide auth login` may open a browser. Default: stdin and stderr are TTYs. */
    readonly isInteractive?: () => boolean;
  };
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
  if (values.capture === true && values["dry-run"] === true) {
    throw new DecideError("invalid_input", "--capture cannot be combined with --dry-run; a dry run stores nothing");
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

/** The packet for one `decide eval` call, with everything read from disk resolved locally. */
type LocalPacket = {
  readonly options: EvalOptions;
  readonly body: unknown;
  readonly records: readonly BindRecord[];
  readonly sources: SetSources | undefined;
};

/** A route resolver that loads the config only when the packet first needs a route. */
function lazyRouter(load: () => Promise<RouteResolver>): RouteResolver {
  return async (request) => (await load())(request);
}

/** Logging never changes the judgment; a failure only adds a warning. */
async function record(
  envelope: Envelope,
  logEntries: readonly LogEntry[],
  capture: { readonly request: EvalPacketResult["request"] } | null,
  deps: CliDeps,
): Promise<Envelope> {
  const warnings = [...envelope.warnings];
  const now = deps.clock();
  for (const [index, entry] of logEntries.entries()) {
    try {
      await deps.recorder.log(entry);
    } catch (error) {
      const prefix = index === 0 ? "log_unavailable" : "shadow_log_unavailable";
      warnings.push(`${prefix}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (capture !== null && capture.request !== null) {
    try {
      const path = await deps.recorder.capture(
        envelope.org,
        { request: { state: capture.request.state, questions: capture.request.questions }, envelope },
        now,
      );
      deps.writeError(`decide: captured to ${path}\n`);
    } catch (error) {
      warnings.push(`capture_unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return warnings.length === envelope.warnings.length ? envelope : { ...envelope, warnings };
}

/**
 * The remote organization this call routes to, or null for a local one (see
 * resolveRemoteOrg: config or routing failures fall back to the local path).
 */
function remoteOrgFor(options: RoutingOptions, deps: CliDeps): Promise<ResolvedRemote | null> {
  return resolveRemoteOrg(deps.loadConfig, options.config, routeRequest(options, deps.cwd));
}

function remoteClient(remote: ResolvedRemote, deps: CliDeps): RemoteClient {
  return new RemoteClient(remote.org, deps.remote ?? {});
}

/** What `decide eval` prints and returns. */
type EvalRun = {
  readonly output: Record<string, unknown>;
  readonly error: Envelope["error"];
  readonly code: number;
};

function evalRunOf(envelope: Envelope, code: number): EvalRun {
  return { output: publicEnvelope(envelope), error: envelope.error, code };
}

async function runEval(argv: readonly string[], deps: CliDeps): Promise<EvalRun> {
  const started = deps.now();
  const decisionId = deps.newId();
  let records: readonly BindRecord[] = [];
  let local: LocalPacket;
  let remote: ResolvedRemote | null = null;
  try {
    const options = parseEvalOptions(argv);
    remote = await remoteOrgFor(options, deps);
    if (remote !== null) {
      if (options.capture) {
        throw new DecideError("invalid_input", "--capture is not available for a remote organization; the service stores no request text");
      }
      // The 90 s budget limits live calls only; a dry run sends nothing.
      if (!options.dryRun) checkRemoteDeadline(options.deadlineMs);
    }
    const raw = parseRequestText(decodeRequest(await readRequestBytes(options.request, deps)));
    const binds = options.binds.map(parseBind);
    let body = raw;
    if (binds.length > 0) {
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        throw new DecideError("invalid_input", "request must be a JSON object");
      }
      const bound = await applyBindings((raw as Record<string, unknown>).state, binds, deps.readFile);
      records = bound.records;
      body = { ...(raw as Record<string, unknown>), state: bound.state };
    }
    const sources = options.setFile === undefined ? undefined : await readSetSources(options.setFile, textReader(deps));
    local = { options, body, records, sources };
  } catch (thrown) {
    // Failures while reading local inputs: nothing was routed or evaluated.
    const error = asDecideError(thrown);
    const envelope: Envelope = {
      ...unresolvedEnvelope(
        { decisionId, org: null, provider: null, model: null, bindings: records, warnings: [], timingMs: Math.round(deps.now() - started) },
        error,
      ),
      set: null,
      request_sha256: null,
    };
    const loggedAt = deps.clock();
    return evalRunOf(await record(envelope, [logEntryFor(envelope, null, loggedAt)], null, deps), exitCodeFor(error.category));
  }
  if (remote !== null) return runRemoteEval(remote, local, decisionId, started, deps);
  const { options, sources } = local;
  const packet = await evalPacket(packetInput(local), {
    resolve: lazyRouter(() => deps.loadRouter(options.config)),
    cwd: deps.cwd,
    now: deps.now,
    clock: deps.clock,
    newId: () => decisionId,
    startedAt: started,
    ...(sources === undefined ? {} : { setLabels: sources.labels }),
  });
  const envelope: Envelope = restoreBindingFiles(packet.envelope, records);
  const code = envelope.error === null ? 0 : exitCodeFor(envelope.error.category);
  return evalRunOf(await record(envelope, packet.logEntries, options.capture ? { request: packet.request } : null, deps), code);
}

function bindingMetas(records: readonly BindRecord[]): { path: string; sha256: string; bytes: number }[] {
  return records.map(({ path, sha256, bytes }) => ({ path, sha256, bytes }));
}

function packetInput(local: LocalPacket): Parameters<typeof evalPacket>[0] {
  const { options, body, records, sources } = local;
  return {
    request: body,
    ...(sources === undefined ? {} : { set_toml: sources.setToml, profiles_toml: sources.profilesToml }),
    bindings_meta: bindingMetas(records),
    ...optional("org", options.org),
    ...optional("provider", options.provider),
    ...optional("model", options.model),
    deadline_ms: options.deadlineMs,
    dry_run: options.dryRun,
  };
}

/**
 * `decide eval` for a remote organization. The packet is first validated
 * locally by the same evalPacket code path, so invalid input never reaches the
 * network and fails exactly as in local mode. A dry run stops there (its route
 * comes from flags, cached defaults, or the evidence-free GET /v2/route). A
 * live call sends the packet, appends the returned log entries locally,
 * restores binding file paths, and prints only the envelope.
 */
async function runRemoteEval(
  remote: ResolvedRemote,
  local: LocalPacket,
  decisionId: string,
  started: number,
  deps: CliDeps,
): Promise<EvalRun> {
  const { options, body, records, sources } = local;
  const client = remoteClient(remote, deps);
  let handedOff = false;
  const resolve: RouteResolver = async () => {
    if (options.dryRun) {
      const target = await remoteTarget(client, { ...optional("provider", options.provider), ...optional("model", options.model) }, "eval");
      return remoteDryRunRoute(remote.org.name, target, remote.reason);
    }
    handedOff = true;
    throw new DecideError("internal", "remote evaluation hand-off");
  };
  const packet = await evalPacket(packetInput(local), {
    resolve,
    cwd: deps.cwd,
    now: deps.now,
    clock: deps.clock,
    newId: () => decisionId,
    startedAt: started,
    ...(sources === undefined ? {} : { setLabels: sources.labels }),
  });
  if (!handedOff) {
    // A local validation failure or an offline dry run: same envelope and log as local mode.
    const envelope: Envelope = restoreBindingFiles(packet.envelope, records);
    const code = envelope.error === null ? 0 : exitCodeFor(envelope.error.category);
    return evalRunOf(await record(envelope, packet.logEntries, null, deps), code);
  }
  try {
    const result = await client.eval({
      request: body,
      ...(sources === undefined ? {} : { set_toml: sources.setToml, profiles_toml: sources.profilesToml }),
      ...optional("provider", options.provider),
      ...optional("model", options.model),
      deadline_ms: options.deadlineMs,
      bindings_meta: bindingMetas(records),
    });
    const { envelope } = result;
    // Only bindings change: each local record gets its file path back, in place.
    const restored: Record<string, unknown> = restoreRemoteBindings(envelope, records);
    const warnings = await appendLogEntries(result.logEntries, deps);
    const output = warnings.length === 0 ? restored : { ...restored, warnings: [...envelope.warnings, ...warnings] };
    return { output, error: envelope.error, code: envelope.error === null ? 0 : exitCodeFor(envelope.error.category) };
  } catch (thrown) {
    const error = asDecideError(thrown);
    const digest = requestDigest(packet.request);
    const envelope: Envelope = {
      ...unresolvedEnvelope(
        {
          decisionId,
          org: remote.org.name,
          provider: options.provider ?? null,
          model: options.model ?? null,
          bindings: records,
          warnings: [],
          timingMs: Math.round(deps.now() - started),
        },
        error,
      ),
      set: packet.envelope.set,
      request_sha256: digest,
    };
    return evalRunOf(await record(envelope, [logEntryFor(envelope, digest, deps.clock())], null, deps), exitCodeFor(error.category));
  }
}

/** Append log entries returned by a remote service; a failure only adds a warning. */
async function appendLogEntries(entries: readonly LogEntry[], deps: CliDeps, label = ""): Promise<string[]> {
  const warnings: string[] = [];
  for (const entry of entries) {
    try {
      await deps.recorder.log(entry);
    } catch (error) {
      const prefix = entry.role === "primary" ? "log_unavailable" : "shadow_log_unavailable";
      warnings.push(`${prefix}${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return warnings;
}

const DECISION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A missing config file means "no remote organizations" for feedback, as before remote mode existed. */
function isMissingConfig(error: unknown): boolean {
  const cause = error instanceof DecideError ? (error.cause as { code?: unknown } | undefined) : undefined;
  return cause?.code === "ENOENT";
}

/**
 * Feedback on a decision logged by a remote organization goes to the service
 * first (POST /v2/feedback); the local append follows only if it succeeds.
 */
async function postRemoteFeedback(
  org: string,
  configPath: string | undefined,
  body: RemoteFeedbackBody,
  deps: CliDeps,
): Promise<void> {
  if (deps.loadConfig === undefined) return;
  let config: Config;
  try {
    config = await deps.loadConfig(configPath);
  } catch (error) {
    if (isMissingConfig(error)) return;
    throw error;
  }
  const configured = orgNamed(config, org);
  if (configured === undefined || !isRemoteOrg(configured)) return;
  await remoteClient({ org: configured, reason: "decision log" }, deps).feedback(body);
}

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
          config: { type: "string" },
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
      await postRemoteFeedback(
        entry.org,
        values.config,
        {
          decision_id: id,
          question: entry.question,
          label: entry.label,
          source: entry.source,
          request_sha256: entry.request_sha256,
        },
        deps,
      );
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
    await postRemoteFeedback(
      entry.org,
      values.config,
      { decision_id: id, expected: entry.expected, ...(entry.note === undefined ? {} : { note: entry.note }) },
      deps,
    );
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
  let body: unknown;
  let values: Record<string, unknown>;
  let deadlineMs = DEFAULT_DEADLINE_MS;
  let remote: ResolvedRemote | null = null;
  try {
    ({ values } = strictly(() =>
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
    ));
    if (values["deadline-ms"] !== undefined) {
      deadlineMs = Number(values["deadline-ms"]);
      if (!Number.isInteger(deadlineMs) || deadlineMs < 1 || deadlineMs > MAX_DEADLINE_MS) {
        throw new DecideError("invalid_input", `--deadline-ms must be an integer from 1 to ${MAX_DEADLINE_MS}`);
      }
    }
    remote = await remoteOrgFor(routingFrom(values), deps);
    // The 90 s budget limits live calls only; a dry run sends nothing.
    if (remote !== null && values["dry-run"] !== true) checkRemoteDeadline(deadlineMs);
    const raw = parseRequestText(decodeRequest(await readRequestBytes(values.request as string | undefined, deps)));
    body = raw;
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
  } catch (thrown) {
    const error = asDecideError(thrown);
    const envelope = unresolvedExtractEnvelope(
      { decisionId, org: null, model: null, requestSha256: null, timingMs: Math.round(deps.now() - started) },
      error,
    );
    deps.write(`${JSON.stringify(envelope)}\n`);
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
  const options = routingFrom(values);
  if (remote !== null) {
    return runRemoteExtract(remote, body, options, deadlineMs, values["dry-run"] === true, decisionId, started, deps);
  }
  const loadExtract = deps.loadExtractRouter;
  const { envelope } = await extractPacket(
    {
      request: body,
      ...optional("org", options.org),
      ...optional("provider", options.provider),
      ...optional("model", options.model),
      deadline_ms: deadlineMs,
      dry_run: values["dry-run"] === true,
    },
    {
      resolveExtract: async (request) => {
        if (loadExtract === undefined) {
          throw new DecideError("policy", "extract routing is not configured; no provider is available");
        }
        return (await loadExtract(options.config))(request);
      },
      cwd: deps.cwd,
      now: deps.now,
      clock: deps.clock,
      newId: () => decisionId,
      startedAt: started,
    },
  );
  deps.write(`${JSON.stringify(envelope)}\n`);
  if (envelope.error !== null) {
    deps.writeError(`decide: ${envelope.error.category}: ${envelope.error.message}\n`);
    return exitCodeFor(envelope.error.category);
  }
  return 0;
}

/** Never called: an extraction dry run returns before it touches the client. */
const OFFLINE_CLAIRIC = Object.freeze({}) as unknown as ClairicClient;

/**
 * `decide extract` for a remote organization: local validation (including the
 * 16 text-field cap) through the same extractPacket path, then either the
 * offline dry-run envelope or POST /v2/extract.
 */
async function runRemoteExtract(
  remote: ResolvedRemote,
  body: unknown,
  options: RoutingOptions,
  deadlineMs: number,
  dryRun: boolean,
  decisionId: string,
  started: number,
  deps: CliDeps,
): Promise<number> {
  const client = remoteClient(remote, deps);
  let handedOff = false;
  const print = (envelope: ExtractEnvelope): number => {
    deps.write(`${JSON.stringify(envelope)}\n`);
    if (envelope.error === null) return 0;
    deps.writeError(`decide: ${envelope.error.category}: ${envelope.error.message}\n`);
    return exitCodeFor(envelope.error.category);
  };
  const { envelope } = await extractPacket(
    {
      request: body,
      ...optional("provider", options.provider),
      ...optional("model", options.model),
      deadline_ms: deadlineMs,
      dry_run: dryRun,
    },
    {
      resolveExtract: async () => {
        if (options.provider !== undefined && options.provider !== "clairic") {
          throw new DecideError("policy", `extract supports only provider "clairic"; got "${options.provider}"`);
        }
        checkRemoteTextFields(body);
        if (dryRun) {
          const target = await remoteTarget(client, { provider: "clairic", ...optional("model", options.model) }, "extract");
          if (!isClairicModel(target.model)) throw new DecideError("policy", `model "${target.model}" is not a Clairic model`);
          return { org: remote.org.name, client: OFFLINE_CLAIRIC, model: target.model, reason: remote.reason };
        }
        validateExtractForClairic(validateExtractRequest(body));
        handedOff = true;
        throw new DecideError("internal", "remote extraction hand-off");
      },
      cwd: deps.cwd,
      now: deps.now,
      clock: deps.clock,
      newId: () => decisionId,
      startedAt: started,
    },
  );
  if (!handedOff) return print(envelope);
  try {
    return print(
      await client.extract({
        request: body,
        ...optional("provider", options.provider),
        ...optional("model", options.model),
        deadline_ms: deadlineMs,
      }),
    );
  } catch (thrown) {
    const error = asDecideError(thrown);
    return print(
      unresolvedExtractEnvelope(
        {
          decisionId,
          org: remote.org.name,
          model: options.model ?? null,
          requestSha256: extractRequestDigest(validateExtractRequest(body)),
          timingMs: Math.round(deps.now() - started),
        },
        error,
      ),
    );
  }
}

async function runRoute(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const { values } = strictly(() =>
      parseArgs({ args: [...argv], allowPositionals: false, strict: true, options: ROUTING_OPTIONS }),
    );
    const options = routingFrom(values);
    const remote = await remoteOrgFor(options, deps);
    if (remote !== null) {
      const route = await remoteClient(remote, deps).route({
        ...optional("provider", options.provider),
        ...optional("model", options.model),
      });
      deps.write(`${JSON.stringify(route)}\n`);
      return 0;
    }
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

const AUTH_ACTIONS = new Set(["login", "status", "logout"]);

async function runAuth(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    const { values, positionals } = strictly(() =>
      parseArgs({
        args: [...argv],
        allowPositionals: true,
        strict: true,
        options: { org: { type: "string" }, config: { type: "string" } },
      }),
    );
    const [action, ...extra] = positionals;
    if (action === undefined || !AUTH_ACTIONS.has(action) || extra.length > 0) {
      throw new DecideError("invalid_input", "usage: decide auth login|status|logout --org ORG");
    }
    if (deps.loadConfig === undefined) throw new DecideError("policy", "decide auth needs a config file");
    const config = await deps.loadConfig(values.config);
    const { org } = resolveOrg(config, { cwd: deps.cwd, ...optional("org", values.org) });
    if (!isRemoteOrg(org)) {
      throw new DecideError(
        "policy",
        `org "${org.name}" is not a remote organization (mode = "remote"); decide auth applies only to remote organizations`,
      );
    }
    const authOrg: RemoteOrg = { name: org.name, url: org.url, tokenFile: org.tokenFile };
    const authDeps: AuthDeps = {
      ...(deps.remote?.fetch === undefined ? {} : { fetch: deps.remote.fetch }),
      ...deps.remote?.auth,
    };
    let result: unknown;
    if (action === "login") {
      const interactive = deps.remote?.isInteractive ?? (() => process.stdin.isTTY === true && process.stderr.isTTY === true);
      if (!interactive()) {
        throw new DecideError("policy", `decide auth login needs an interactive terminal (org "${org.name}")`);
      }
      result = await login(authOrg, authDeps);
    } else if (action === "status") {
      result = await authStatus(authOrg, authDeps);
    } else {
      result = await logout(authOrg, authDeps);
    }
    deps.write(`${JSON.stringify(result)}\n`);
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
    "auth",
    "version",
  ]);
  if (command !== undefined && knownCommands.has(command) && hasHelpFlag(rest)) {
    deps.write(USAGE);
    return 0;
  }
  switch (command) {
    case "eval": {
      const { output, error, code } = await runEval(rest, deps);
      deps.write(`${JSON.stringify(output)}\n`);
      if (error !== null) {
        deps.writeError(`decide: ${error.category}: ${error.message}\n`);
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
    case "auth":
      return runAuth(rest, deps);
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

function configPathOf(configPath: string | undefined): string {
  return configPath ?? process.env.DECIDE_CONFIG ?? defaultConfigPath();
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
    loadRouter: async (configPath) => configRouter(await loadConfig(configPathOf(configPath))),
    loadExtractRouter: async (configPath) => configExtractRouter(await loadConfig(configPathOf(configPath))),
    loadConfig: (configPath) => loadConfig(configPathOf(configPath)),
    remote: {},
    recorder: fileRecorder(defaultStateDir()),
    now: () => performance.now(),
    clock: () => new Date(),
    newId: () => randomUUIDv7(),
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

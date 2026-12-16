import { lstatSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { applyBindings, parseBind, type BindRecord } from "./bind.ts";
import { CONTRACT_VERSION, parseNativeRequest, publicEnvelope } from "./contract.ts";
import { answeredEnvelope, unresolvedEnvelope, type Envelope, type EnvelopeContext } from "./envelope.ts";
import { DecideError, asDecideError, exitCodeFor } from "./errors.ts";
import { evaluate } from "./execute.ts";
import { canonicalJson, logEntryFor, sha256Hex } from "./log.ts";
import { checkRemoteDeadline, RemoteClient, remoteDryRunRoute, remoteTarget, resolveRemoteOrg, restoreRemoteBindings } from "./remote.ts";
import type { Route, RouteRequest } from "./route.ts";
import { readSetSources, type SetSources } from "./set-file.ts";
import { escalationsFor, parseSetToml, profileFor, ruleEvaluations, validateSetState, type QuestionSet } from "./sets.ts";
import type { JsonValue, NativeRequest } from "./types.ts";
import { parseRequestText, validateForProvider, validateSetBody, type ProviderLimits } from "./validate.ts";
import type { CliDeps } from "./cli.ts";

export const DEFAULT_CONCURRENCY = 4;
export const MAX_CONCURRENCY = 16;
export const DEFAULT_MAX_FILE_BYTES = 262_144;
const MAX_ALLOWED_FILE_BYTES = 16 * 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_DEADLINE_MS = 10_000;
const MAX_DEADLINE_MS = 600_000;

const SEGMENT = /^[A-Za-z0-9_-]+$/;
const RESERVED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);
const IGNORED_GLOB_DIRS = new Set([".git", "node_modules"]);

type MutableObject = { [key: string]: JsonValue };

function isObject(value: unknown): value is MutableObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate a dot-separated field path inside `state`. */
export function parseFieldPath(flagName: string, rawPath: string): readonly string[] {
  if (rawPath.trim() === "") {
    throw new DecideError("invalid_input", `${flagName} must be a non-empty dot path`);
  }
  const segments = rawPath.split(".");
  if (!segments.every((segment) => SEGMENT.test(segment) && !RESERVED_SEGMENTS.has(segment))) {
    throw new DecideError(
      "invalid_input",
      `${flagName} "${rawPath}" must use dot-separated [A-Za-z0-9_-] segments, excluding __proto__, constructor, and prototype`,
    );
  }
  return segments;
}

/** Insert a string value at `segments` in a cloned state object without overwriting existing keys. */
export function setStateField(baseState: unknown, segments: readonly string[], value: string, flagName: string): MutableObject {
  if (baseState !== undefined && !isObject(baseState)) {
    throw new DecideError("invalid_input", `${flagName} requires state to be an object`);
  }
  const root: MutableObject = structuredClone(baseState ?? {}) as MutableObject;
  let node = root;
  for (const segment of segments.slice(0, -1)) {
    const next = Object.hasOwn(node, segment) ? node[segment] : undefined;
    if (next === undefined) {
      const created: MutableObject = {};
      node[segment] = created;
      node = created;
    } else if (isObject(next)) {
      node = next;
    } else {
      throw new DecideError("invalid_input", `${flagName} path ${segments.join(".")} crosses a non-object`);
    }
  }
  const leaf = segments[segments.length - 1] as string;
  if (Object.hasOwn(node, leaf)) {
    throw new DecideError("invalid_input", `${flagName} would overwrite state.${segments.join(".")}`);
  }
  node[leaf] = value;
  return root;
}

type FileTarget = {
  readonly displayPath: string;
  readonly fullPath: string;
};

type SkippedFile = {
  readonly file: string;
  readonly reason: string;
};

function hasIgnoredDir(relPath: string): boolean {
  return relPath.split(/[\\/]/).some((part) => IGNORED_GLOB_DIRS.has(part));
}

async function discoverTargets(
  positionals: readonly string[],
  root: string | undefined,
  includes: readonly string[],
  cwd: string,
): Promise<{ readonly targets: readonly FileTarget[]; readonly skipped: readonly SkippedFile[] }> {
  if (includes.length > 0 && root === undefined) {
    throw new DecideError("invalid_input", "--include requires --root DIR");
  }
  if (root !== undefined && includes.length === 0) {
    throw new DecideError("invalid_input", "--root requires at least one --include GLOB");
  }
  const targets: FileTarget[] = [];
  const skipped: SkippedFile[] = [];
  const seen = new Set<string>();

  const addCandidate = (fullPath: string, displayPath: string): void => {
    if (seen.has(fullPath)) return;
    seen.add(fullPath);
    try {
      const stat = lstatSync(fullPath);
      if (stat.isSymbolicLink()) {
        skipped.push({ file: displayPath, reason: "symlink" });
        return;
      }
      if (stat.isDirectory()) {
        skipped.push({ file: displayPath, reason: "directory" });
        return;
      }
      if (!stat.isFile()) {
        skipped.push({ file: displayPath, reason: "not_regular_file" });
        return;
      }
    } catch {
      // Let per-file read report missing/unreadable files as unresolved.
    }
    targets.push({ displayPath, fullPath });
  };

  for (const item of positionals) {
    const fullPath = resolve(cwd, item);
    addCandidate(fullPath, item);
  }

  if (root !== undefined) {
    const rootAbs = resolve(cwd, root);
    const matched = new Set<string>();
    for (const pattern of includes) {
      const glob = new Bun.Glob(pattern);
      for await (const rel of glob.scan({ cwd: rootAbs, onlyFiles: false, dot: false })) {
        if (hasIgnoredDir(rel)) continue;
        matched.add(rel);
      }
    }
    for (const rel of [...matched].sort()) {
      const fullPath = resolve(rootAbs, rel);
      const relToRoot = relative(rootAbs, fullPath);
      if (relToRoot === "" || relToRoot === ".." || relToRoot.startsWith("../") || relToRoot.startsWith("..\\") || isAbsolute(relToRoot)) {
        skipped.push({ file: rel, reason: "outside_root" });
        continue;
      }
      addCandidate(fullPath, relToRoot);
    }
  }

  if (targets.length === 0 && skipped.length === 0) {
    throw new DecideError("invalid_input", "eval-files requires at least one FILE or --root/--include match");
  }
  return { targets, skipped };
}

function withSetOutcome(answered: Envelope, set: QuestionSet, providerName: string, model: string): Envelope {
  const profile = profileFor(set, providerName, model);
  const escalations = escalationsFor(set, answered.answers, profile);
  return {
    ...answered,
    outcome: escalations.length > 0 ? "escalate" : "proceed",
    shadow: !profile.calibrated,
    set: { name: set.name, version: set.version, digest: set.digest },
    threshold_profile: { id: profile.id, calibrated: profile.calibrated },
    escalations,
    rule_evaluations: ruleEvaluations(set, answered.answers, profile),
  };
}

function parseIntRange(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new DecideError("invalid_input", `${name} must be an integer from ${min} to ${max}`);
  }
  return parsed;
}

function looksBinary(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export async function runEvalFiles(argv: readonly string[], deps: CliDeps): Promise<number> {
  const overallStart = deps.now();
  try {
    const { values, positionals } = (() => {
      try {
        return parseArgs({
          args: [...argv],
          allowPositionals: true,
          strict: true,
          options: {
            org: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
            config: { type: "string" },
            request: { type: "string" },
            "set-file": { type: "string" },
            bind: { type: "string", multiple: true },
            "bind-field": { type: "string" },
            "path-field": { type: "string" },
            root: { type: "string" },
            include: { type: "string", multiple: true },
            concurrency: { type: "string" },
            "deadline-ms": { type: "string" },
            "max-file-bytes": { type: "string" },
            "dry-run": { type: "boolean", default: false },
          },
        });
      } catch (error) {
        throw new DecideError("invalid_input", error instanceof Error ? error.message : String(error));
      }
    })();

    const concurrency = parseIntRange("--concurrency", values.concurrency as string | undefined, DEFAULT_CONCURRENCY, 1, MAX_CONCURRENCY);
    const deadlineMs = parseIntRange("--deadline-ms", values["deadline-ms"] as string | undefined, DEFAULT_DEADLINE_MS, 1, MAX_DEADLINE_MS);
    const maxFileBytes = parseIntRange(
      "--max-file-bytes",
      values["max-file-bytes"] as string | undefined,
      DEFAULT_MAX_FILE_BYTES,
      1,
      MAX_ALLOWED_FILE_BYTES,
    );
    const bindField = parseFieldPath("--bind-field", (values["bind-field"] as string | undefined) ?? "file.text");
    const pathField =
      values["path-field"] === undefined ? null : parseFieldPath("--path-field", values["path-field"] as string);
    const dryRun = values["dry-run"] === true;

    const textReader = async (path: string) => new TextDecoder("utf-8", { fatal: true }).decode(await deps.readFile(path));

    // Routing flags, also used to detect a remote organization before any file is read.
    const routeReq: RouteRequest = {
      cwd: deps.cwd,
      ...(values.org === undefined ? {} : { org: values.org as string }),
      ...(values.provider === undefined ? {} : { provider: values.provider as string }),
      ...(values.model === undefined ? {} : { model: values.model as string }),
    };
    const remote = await resolveRemoteOrg(deps.loadConfig, values.config as string | undefined, routeReq);
    // The 90 s budget limits live calls only; a dry run sends nothing.
    if (remote !== null && !dryRun) checkRemoteDeadline(deadlineMs);

    let set: QuestionSet | null = null;
    let sources: SetSources | undefined;
    if (values["set-file"] !== undefined) {
      sources = await readSetSources(values["set-file"] as string, textReader);
      set = parseSetToml(sources.setToml, sources.profilesToml, sources.labels);
    }

    let rawTemplate: unknown;
    if (values.request !== undefined) {
      const reqPath = values.request as string;
      let bytes: Uint8Array;
      try {
        bytes = await deps.readFile(reqPath);
      } catch (error) {
        throw new DecideError("invalid_input", `cannot read request from ${reqPath}`, { cause: error });
      }
      if (bytes.byteLength > MAX_REQUEST_BYTES) {
        throw new DecideError("invalid_input", `request exceeds ${MAX_REQUEST_BYTES} bytes`);
      }
      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      } catch (error) {
        throw new DecideError("invalid_input", "request is not valid UTF-8", { cause: error });
      }
      rawTemplate = parseRequestText(text);
    } else if (set !== null) {
      rawTemplate = { state: {} };
    } else {
      throw new DecideError("invalid_input", "eval-files requires --request FILE or --set-file FILE");
    }

    if (!isObject(rawTemplate)) {
      throw new DecideError("invalid_input", "request template must be a JSON object");
    }

    const staticBinds = ((values.bind as string[] | undefined) ?? []).map(parseBind);
    let baseState: unknown = rawTemplate.state;
    let staticBindRecords: readonly BindRecord[] = [];
    if (staticBinds.length > 0) {
      const applied = await applyBindings(baseState, staticBinds, deps.readFile);
      baseState = applied.state;
      staticBindRecords = applied.records;
    }

    // Resolve routing once upfront so policy/config failures abort cleanly before reading files.
    // A local route evaluates in process; a remote organization gets a client
    // (live) or an offline route from flags, cached defaults, or GET /v2/route (dry run).
    let route: Route | null = null;
    let client: RemoteClient | null = null;
    let routed: { org: string; provider: string | null; model: string | null; limits: ProviderLimits | null };
    if (remote === null) {
      const resolver = await deps.loadRouter(values.config as string | undefined);
      route = await resolver(routeReq);
      routed = { org: route.org, provider: route.provider.name, model: route.model, limits: route.provider.limits };
    } else {
      client = new RemoteClient(remote.org, deps.remote ?? {});
      if (dryRun) {
        const offline = remoteDryRunRoute(
          remote.org.name,
          await remoteTarget(client, { ...(routeReq.provider === undefined ? {} : { provider: routeReq.provider }), ...(routeReq.model === undefined ? {} : { model: routeReq.model }) }, "eval"),
          remote.reason,
        );
        routed = { org: offline.org, provider: offline.provider.name, model: offline.model, limits: offline.provider.limits };
      } else {
        routed = { org: remote.org.name, provider: routeReq.provider ?? null, model: routeReq.model ?? null, limits: null };
      }
    }

    const { targets, skipped: discoverySkipped } = await discoverTargets(
      positionals,
      values.root as string | undefined,
      (values.include as string[] | undefined) ?? [],
      deps.cwd,
    );

    const skipped: SkippedFile[] = [...discoverySkipped];
    const warnings: string[] = dryRun ? ["dry_run: no provider calls were made"] : [];
    const results: Array<Record<string, unknown> | null> = new Array(targets.length).fill(null);
    /** The provider and model the remote service reported, when no flag named them. */
    let servedBy: { provider: string; model: string | null } | null = null;
    let nextIndex = 0;

    const processOne = async (index: number): Promise<void> => {
      const target = targets[index] as FileTarget;
      const started = deps.now();
      const decisionId = deps.newId();
      let request: NativeRequest | null = null;
      let fileBindRecord: BindRecord | null = null;

      try {
        let bytes: Uint8Array;
        try {
          bytes = await deps.readFile(target.fullPath);
        } catch (error) {
          throw new DecideError("invalid_input", `cannot read file ${target.displayPath}`, { cause: error });
        }
        if (bytes.byteLength > maxFileBytes) {
          skipped.push({ file: target.displayPath, reason: `exceeds_max_file_bytes (${bytes.byteLength} > ${maxFileBytes})` });
          return;
        }
        if (looksBinary(bytes)) {
          skipped.push({ file: target.displayPath, reason: "non_utf8_or_binary" });
          return;
        }
        let fileText: string;
        try {
          fileText = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          skipped.push({ file: target.displayPath, reason: "non_utf8_or_binary" });
          return;
        }

        let stateObj = setStateField(baseState, bindField, fileText, "--bind-field");
        if (pathField !== null) {
          stateObj = setStateField(stateObj, pathField, target.displayPath, "--path-field");
        }
        fileBindRecord = {
          path: bindField.join("."),
          file: target.displayPath,
          bytes: bytes.byteLength,
          sha256: sha256Hex(bytes),
        };

        const body: Record<string, unknown> = { ...rawTemplate, state: stateObj };
        if (set !== null) {
          request = { kind: "native", state: validateSetState(set, validateSetBody(body)), questions: set.questions };
        } else {
          request = parseNativeRequest(body);
        }
        const requestSha = sha256Hex(canonicalJson({ state: request.state, questions: request.questions }));

        if (dryRun) {
          validateForProvider(request, routed.provider as string, routed.limits as ProviderLimits);
          results[index] = {
            file: target.displayPath,
            decision_id: decisionId,
            status: "answered",
            outcome: null,
            calibration_status: set === null ? "not_applicable" : "not_evaluated",
            escalations: [],
            answers: {},
            timing_ms: Math.round(deps.now() - started),
            usage: null,
            request_sha256: requestSha,
            error: null,
          };
          return;
        }

        if (client !== null) {
          // Remote: send the locally built packet; the service answers with the envelope and log entries.
          const bindings = [...staticBindRecords, fileBindRecord];
          const result = await client.eval({
            request: body,
            ...(sources === undefined ? {} : { set_toml: sources.setToml, profiles_toml: sources.profilesToml }),
            ...(routeReq.provider === undefined ? {} : { provider: routeReq.provider }),
            ...(routeReq.model === undefined ? {} : { model: routeReq.model }),
            deadline_ms: deadlineMs,
            bindings_meta: bindings.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
          });
          const remoteEnvelope = result.envelope;
          restoreRemoteBindings(remoteEnvelope, bindings);
          for (const entry of result.logEntries) {
            try {
              await deps.recorder.log(entry);
            } catch (logError) {
              warnings.push(`log_unavailable (${target.displayPath}): ${logError instanceof Error ? logError.message : String(logError)}`);
            }
          }
          if (servedBy === null && remoteEnvelope.provider !== null) {
            servedBy = { provider: remoteEnvelope.provider, model: remoteEnvelope.model };
          }
          const remoteError = remoteEnvelope.error;
          results[index] = {
            file: target.displayPath,
            decision_id: remoteEnvelope.decision_id,
            status: remoteError === null ? "answered" : "unresolved",
            outcome: remoteEnvelope.outcome,
            calibration_status: remoteEnvelope.calibration_status,
            escalations: remoteEnvelope.escalations,
            answers: remoteEnvelope.answers,
            timing_ms: remoteEnvelope.timing_ms,
            usage: remoteEnvelope.usage,
            request_sha256: requestSha,
            error:
              remoteError === null
                ? null
                : { category: remoteError.category, message: remoteError.message, outcome_unknown: remoteEnvelope.outcome_unknown },
          };
          return;
        }
        if (route === null) throw new DecideError("internal", "no local route");
        const evalResult = await evaluate(request, route.provider, { model: route.model, deadlineMs });
        const context: EnvelopeContext = {
          decisionId,
          org: route.org,
          provider: route.provider.name,
          model: evalResult.model,
          bindings: [...staticBindRecords, fileBindRecord],
          warnings: [],
          timingMs: Math.round(deps.now() - started),
        };
        const rawEnvelope = answeredEnvelope(context, evalResult.answers, evalResult.usage);
        const finalEnvelope: Envelope = {
          ...(set === null ? rawEnvelope : withSetOutcome(rawEnvelope, set, route.provider.name, evalResult.model)),
          request_sha256: requestSha,
        };
        try {
          await deps.recorder.log(logEntryFor(finalEnvelope, requestSha, deps.clock()));
        } catch (logError) {
          warnings.push(`log_unavailable (${target.displayPath}): ${logError instanceof Error ? logError.message : String(logError)}`);
        }
        const pub = publicEnvelope(finalEnvelope);
        results[index] = {
          file: target.displayPath,
          decision_id: decisionId,
          status: "answered",
          outcome: pub.outcome,
          calibration_status: pub.calibration_status,
          escalations: pub.escalations,
          answers: pub.answers,
          timing_ms: pub.timing_ms,
          usage: pub.usage,
          request_sha256: requestSha,
          error: null,
        };
      } catch (thrown) {
        const error = asDecideError(thrown);
        const requestSha =
          request === null ? null : sha256Hex(canonicalJson({ state: request.state, questions: request.questions }));
        const context: EnvelopeContext = {
          decisionId,
          org: routed.org,
          provider: routed.provider,
          model: routed.model,
          bindings: fileBindRecord === null ? staticBindRecords : [...staticBindRecords, fileBindRecord],
          warnings: [],
          timingMs: Math.round(deps.now() - started),
        };
        const failedEnvelope: Envelope = {
          ...unresolvedEnvelope(context, error),
          set: set === null ? null : { name: set.name, version: set.version, digest: set.digest },
          request_sha256: requestSha,
        };
        if (!dryRun) {
          try {
            await deps.recorder.log(logEntryFor(failedEnvelope, requestSha, deps.clock()));
          } catch (logError) {
            warnings.push(`log_unavailable (${target.displayPath}): ${logError instanceof Error ? logError.message : String(logError)}`);
          }
        }
        results[index] = {
          file: target.displayPath,
          decision_id: decisionId,
          status: "unresolved",
          outcome: "unresolved",
          calibration_status: set === null ? "not_applicable" : "not_evaluated",
          escalations: [],
          answers: {},
          timing_ms: Math.round(deps.now() - started),
          usage: null,
          request_sha256: requestSha,
          error: { category: error.category, message: error.message, outcome_unknown: error.outcomeUnknown },
        };
      }
    };

    const workerCount = Math.min(concurrency, Math.max(1, targets.length));
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const i = nextIndex;
        if (i >= targets.length) break;
        nextIndex += 1;
        await processOne(i);
      }
    });
    await Promise.all(workers);

    const finalResults = results.filter((item): item is Record<string, unknown> => item !== null);
    let answeredCount = 0;
    let proceedCount = 0;
    let escalateCount = 0;
    let unresolvedCount = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let hasUsage = false;

    for (const row of finalResults) {
      if (row.status === "answered") answeredCount += 1;
      else unresolvedCount += 1;
      if (row.outcome === "proceed") proceedCount += 1;
      if (row.outcome === "escalate") escalateCount += 1;
      const usage = row.usage as { input_tokens?: number; output_tokens?: number } | null;
      if (usage !== null && usage !== undefined) {
        hasUsage = true;
        if (typeof usage.input_tokens === "number") totalInputTokens += usage.input_tokens;
        if (typeof usage.output_tokens === "number") totalOutputTokens += usage.output_tokens;
      }
    }

    // Assigned inside the workers; TypeScript cannot see that through the closure.
    const served = servedBy as { provider: string; model: string | null } | null;
    const summary = {
      schema_version: CONTRACT_VERSION,
      kind: "eval-files",
      org: routed.org,
      provider: routed.provider ?? served?.provider ?? null,
      model: routed.model ?? served?.model ?? null,
      set: set === null ? null : { name: set.name, version: set.version, digest: set.digest },
      dry_run: dryRun,
      counts: {
        total: finalResults.length + skipped.length,
        answered: answeredCount,
        proceed: proceedCount,
        escalate: escalateCount,
        unresolved: unresolvedCount,
        skipped: skipped.length,
      },
      timing_ms: Math.round(deps.now() - overallStart),
      usage_total: hasUsage ? { input_tokens: totalInputTokens, output_tokens: totalOutputTokens } : null,
      results: finalResults,
      skipped,
      warnings,
    };

    deps.write(`${JSON.stringify(summary)}\n`);
    return unresolvedCount > 0 ? exitCodeFor("unavailable") : 0;
  } catch (thrown) {
    const error = asDecideError(thrown);
    deps.write(`${JSON.stringify({ error: { category: error.category, message: error.message } })}\n`);
    deps.writeError(`decide: ${error.category}: ${error.message}\n`);
    return exitCodeFor(error.category);
  }
}

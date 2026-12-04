import { appendFile, chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Envelope } from "./envelope.ts";

/** Log rotation size and retention defaults. */
export const ROTATE_BYTES = 10 * 1024 * 1024;
export const RETENTION_DAYS = 90;
const LOG_FILE = "decisions.jsonl";
const ROTATED = /^decisions-\d{8}T\d{6}Z(-\d+)?\.jsonl$/;
/** Directory for calls that failed before a company was resolved. */
export const UNROUTED = "_unrouted";

export function defaultStateDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  return env.DECIDE_STATE_DIR ?? join(homedir(), ".local", "state", "agent-decisions");
}

/** JSON with object keys sorted, so equal requests hash equally. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(data: string | Uint8Array): string {
  return Bun.CryptoHasher.hash("sha256", data, "hex");
}

/** Parse newline-delimited JSON strictly; rejects malformed or truncated lines. */
export function parseJsonl<T = unknown>(input: string | Uint8Array): T[] {
  const parsed = Bun.JSONL.parseChunk(input);
  if (parsed.error !== null) throw parsed.error;
  if (!parsed.done) throw new SyntaxError("incomplete trailing JSONL entry");
  return parsed.values as T[];
}

/** One metadata line. Raw state is never included. */
export type LogEntry = {
  readonly ts: string;
  /** Shared by a primary call and its shadows. */
  readonly decision_id: string;
  /** "primary" is the call shown to the caller; "shadow" runs only for calibration. */
  readonly role: "primary" | "shadow";
  readonly org: string | null;
  readonly set: Envelope["set"];
  readonly provider: string | null;
  readonly model: string | null;
  readonly outcome: Envelope["outcome"];
  readonly shadow: boolean;
  readonly answers: Envelope["answers"];
  readonly timing_ms: number;
  readonly error_category: string | null;
  readonly outcome_unknown: boolean;
  readonly request_sha256: string | null;
  readonly bindings: readonly { readonly path: string; readonly sha256: string; readonly bytes: number }[];
};

export function logEntryFor(
  envelope: Envelope,
  requestSha256: string | null,
  now: Date,
  role: LogEntry["role"] = "primary",
): LogEntry {
  return {
    ts: now.toISOString(),
    decision_id: envelope.decision_id,
    role,
    org: envelope.org,
    set: envelope.set,
    provider: envelope.provider,
    model: envelope.model,
    outcome: envelope.outcome,
    shadow: envelope.shadow,
    answers: envelope.answers,
    timing_ms: envelope.timing_ms,
    error_category: envelope.error?.category ?? null,
    outcome_unknown: envelope.outcome_unknown,
    request_sha256: requestSha256,
    bindings: envelope.bindings.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
  };
}

async function ensurePrivateDir(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  await chmod(path, 0o700);
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

async function rotateIfNeeded(dir: string, incoming: number, now: Date): Promise<void> {
  const file = join(dir, LOG_FILE);
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    return;
  }
  if (size + incoming <= ROTATE_BYTES) return;
  const base = `decisions-${stamp(now)}`;
  let target = join(dir, `${base}.jsonl`);
  for (let n = 1; await exists(target); n += 1) {
    target = join(dir, `${base}-${n}.jsonl`);
  }
  await rename(file, target);
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Delete rotated logs and captures older than the retention period. */
export async function pruneOld(dir: string, now: Date): Promise<void> {
  const cutoff = now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const candidates: string[] = [];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (ROTATED.test(name)) candidates.push(join(dir, name));
  }
  const captures = join(dir, "captures");
  for (const name of await readdir(captures).catch(() => [] as string[])) {
    if (name.endsWith(".json")) candidates.push(join(captures, name));
  }
  for (const path of candidates) {
    const info = await stat(path).catch(() => undefined);
    if (info !== undefined && info.mtimeMs < cutoff) {
      await unlink(path).catch(() => undefined);
    }
  }
}

export const EXPECTED_OUTCOMES = ["proceed", "escalate"] as const;
export type ExpectedOutcome = (typeof EXPECTED_OUTCOMES)[number];

/** What a logged call should have returned, as judged afterwards: the ground truth for re-tuning. */
export type FeedbackEntry = {
  readonly ts: string;
  readonly org: string;
  readonly decision_id: string;
  readonly expected: ExpectedOutcome;
  readonly note?: string;
};

export type QuestionFeedbackEntry = {
  readonly schema_version: 2;
  readonly ts: string;
  readonly org: string;
  readonly decision_id: string;
  readonly request_sha256: string;
  readonly question: string;
  readonly label: boolean | string | number | null;
  readonly source: string;
};

export type Recorder = {
  lookupDecision?(decisionId: string): Promise<readonly LogEntry[]>;
  questionFeedback?(entry: QuestionFeedbackEntry): Promise<void>;
  log(entry: LogEntry): Promise<void>;
  capture(org: string | null, payload: unknown, now: Date): Promise<string>;
  feedback(entry: FeedbackEntry): Promise<void>;
  /** Companies whose decision logs, current or rotated, contain this decision ID. */
  orgsForDecision(decisionId: string): Promise<readonly string[]>;
};

/** File-backed recorder: one directory per company. */
export function fileRecorder(stateDir: string): Recorder {
  const dirFor = (org: string | null): string => join(stateDir, org ?? UNROUTED);
  return {
    async lookupDecision(decisionId) {
      const found: LogEntry[] = [];
      for (const dirEntry of await readdir(stateDir, { withFileTypes: true }).catch(() => [])) {
        if (!dirEntry.isDirectory() || dirEntry.name === UNROUTED) continue;
        const org = dirEntry.name;
        const dir = join(stateDir, org);
        for (const file of (await readdir(dir).catch(() => [] as string[])).filter((name) => name === LOG_FILE || ROTATED.test(name))) {
          const bytes = await Bun.file(join(dir, file)).bytes().catch(() => undefined);
          if (bytes === undefined) continue;
          for (const entry of parseJsonl<LogEntry>(bytes)) {
            if (entry.decision_id === decisionId && entry.org === org) found.push(entry);
          }
        }
      }
      return found;
    },
    async questionFeedback(entry) {
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dirFor(entry.org));
      await appendFile(join(dirFor(entry.org), "question-feedback.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },
    async log(entry) {
      const dir = dirFor(entry.org);
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dir);
      const line = `${JSON.stringify(entry)}\n`;
      const now = new Date(entry.ts);
      await rotateIfNeeded(dir, Buffer.byteLength(line), now);
      await appendFile(join(dir, LOG_FILE), line, { mode: 0o600 });
      await pruneOld(dir, now);
    },
    async feedback(entry) {
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dirFor(entry.org));
      await appendFile(join(dirFor(entry.org), "feedback.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },
    async orgsForDecision(decisionId) {
      const needle = `"decision_id":${JSON.stringify(decisionId)}`;
      const orgs: string[] = [];
      for (const dirEntry of await readdir(stateDir, { withFileTypes: true }).catch(() => [])) {
        if (!dirEntry.isDirectory() || dirEntry.name === UNROUTED) continue;
        const org = dirEntry.name;
        const dir = join(stateDir, org);
        const files = (await readdir(dir).catch(() => [] as string[])).filter((name) => name === LOG_FILE || ROTATED.test(name));
        for (const file of files) {
          if ((await readFile(join(dir, file), "utf8").catch(() => "")).includes(needle)) {
            orgs.push(org);
            break;
          }
        }
      }
      return orgs;
    },
    async capture(org, payload, now) {
      const dir = join(dirFor(org), "captures");
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dirFor(org));
      await ensurePrivateDir(dir);
      const text = `${JSON.stringify(payload, null, 2)}\n`;
      const path = join(dir, `${stamp(now)}-${sha256Hex(text).slice(0, 12)}.json`);
      await writeFile(path, text, { mode: 0o600, flag: "wx" });
      return path;
    },
  };
}

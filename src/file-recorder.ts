import { appendFile, chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DecideError } from "./errors.ts";
import { sha256Hex, type LogEntry, type Recorder } from "./log.ts";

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

/** Parse newline-delimited JSON strictly; rejects malformed or truncated lines. */
export function parseJsonl<T = unknown>(input: string | Uint8Array): T[] {
  const parsed = Bun.JSONL.parseChunk(input);
  if (parsed.error !== null) throw parsed.error;
  if (!parsed.done) throw new SyntaxError("incomplete trailing JSONL entry");
  return parsed.values as T[];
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

/** Organization names that may become a state directory (config.ts ORG_NAME). */
const SAFE_ORG = /^[a-z][a-z0-9_-]*$/;

export type FileRecorderOptions = {
  /** Local wall clock for log pruning (tests). Never taken from an entry. */
  readonly now?: () => Date;
};

/** File-backed recorder: one directory per company. */
export function fileRecorder(stateDir: string, options: FileRecorderOptions = {}): Recorder {
  const localNow = options.now ?? (() => new Date());
  const dirFor = (org: string | null): string => {
    if (org === null) return join(stateDir, UNROUTED);
    // Defense in depth: an entry's org must never name a path outside stateDir.
    if (!SAFE_ORG.test(org)) throw new DecideError("internal", `refusing to record for organization ${JSON.stringify(org)}: not a valid organization name`);
    return join(stateDir, org);
  };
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
      const dir = dirFor(entry.org);
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dir);
      await appendFile(join(dir, "question-feedback.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    },
    async log(entry) {
      const dir = dirFor(entry.org);
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dir);
      const line = `${JSON.stringify(entry)}\n`;
      // The rotated file name follows the entry; pruning always uses the local clock.
      const entryTime = new Date(entry.ts);
      await rotateIfNeeded(dir, Buffer.byteLength(line), Number.isFinite(entryTime.getTime()) ? entryTime : localNow());
      await appendFile(join(dir, LOG_FILE), line, { mode: 0o600 });
      await pruneOld(dir, localNow());
    },
    async feedback(entry) {
      const dir = dirFor(entry.org);
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(dir);
      await appendFile(join(dir, "feedback.jsonl"), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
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
      const orgDir = dirFor(org);
      const dir = join(orgDir, "captures");
      await ensurePrivateDir(stateDir);
      await ensurePrivateDir(orgDir);
      await ensurePrivateDir(dir);
      const text = `${JSON.stringify(payload, null, 2)}\n`;
      const path = join(dir, `${stamp(now)}-${sha256Hex(text).slice(0, 12)}.json`);
      await writeFile(path, text, { mode: 0o600, flag: "wx" });
      return path;
    },
  };
}

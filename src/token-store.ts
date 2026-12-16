import { randomBytes } from "node:crypto";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DecideError } from "./errors.ts";

/** Cached `GET <url>/v2/route` defaults for offline `--dry-run`. */
export type RouteDefaults = {
  readonly default_provider: string;
  readonly default_model: string;
};

/**
 * On-disk shape of `<token_file>` (JSON, mode 0600). Field names are snake_case
 * because the file is a stable external format.
 */
export type TokenFile = {
  readonly version: 1;
  readonly access_token: string;
  /** Absent when the authorization server issued no refresh token. */
  readonly refresh_token?: string;
  /** Access-token expiry, epoch seconds. */
  readonly expires_at: number;
  readonly token_endpoint: string;
  readonly revocation_endpoint?: string;
  /** `decide-cli`, or the client_id issued by dynamic client registration. */
  readonly client_id: string;
  /** Canonical resource indicator sent on every token request. */
  readonly resource: string;
  readonly issuer: string;
  readonly scope?: string;
  readonly route_defaults: RouteDefaults | null;
  /** Epoch seconds of the last login or refresh. */
  readonly obtained_at: number;
};

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function isString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function parseRouteDefaults(value: unknown): RouteDefaults | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  return isString(record.default_provider) && isString(record.default_model)
    ? { default_provider: record.default_provider, default_model: record.default_model }
    : null;
}

/** Validate a parsed token file; returns undefined for anything malformed. */
export function parseTokenFile(value: unknown): TokenFile | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const r = value as Record<string, unknown>;
  if (
    !isString(r.access_token) ||
    typeof r.expires_at !== "number" ||
    !Number.isFinite(r.expires_at) ||
    !isString(r.token_endpoint) ||
    !isString(r.client_id) ||
    !isString(r.resource) ||
    !isString(r.issuer)
  ) {
    return undefined;
  }
  return {
    version: 1,
    access_token: r.access_token,
    ...(isString(r.refresh_token) ? { refresh_token: r.refresh_token } : {}),
    expires_at: r.expires_at,
    token_endpoint: r.token_endpoint,
    ...(isString(r.revocation_endpoint) ? { revocation_endpoint: r.revocation_endpoint } : {}),
    client_id: r.client_id,
    resource: r.resource,
    issuer: r.issuer,
    ...(isString(r.scope) ? { scope: r.scope } : {}),
    route_defaults: parseRouteDefaults(r.route_defaults),
    obtained_at: typeof r.obtained_at === "number" ? r.obtained_at : 0,
  };
}

/** Read the token file. Missing or malformed files return undefined. */
export async function readTokenFile(path: string): Promise<TokenFile | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw new DecideError("internal", `could not read token file ${path}`, { cause: error });
  }
  try {
    return parseTokenFile(JSON.parse(text));
  } catch {
    return undefined;
  }
}

/**
 * Write a file atomically: missing parent directories are created with mode
 * 0700, the content goes to a 0600 temporary file in the same directory, is
 * fsynced, and is renamed over the target.
 */
export async function writeFileAtomic(path: string, content: string): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  let renamed = false;
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    await rename(temp, path);
    renamed = true;
  } finally {
    if (!renamed) {
      await handle.close().catch(() => undefined);
      await unlink(temp).catch(() => undefined);
    }
  }
}

export async function writeTokenFile(path: string, token: TokenFile): Promise<void> {
  await writeFileAtomic(path, `${JSON.stringify(token, null, 2)}\n`);
}

/** Delete the token file. Returns false when it did not exist. */
export async function removeTokenFile(path: string): Promise<boolean> {
  try {
    await unlink(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw new DecideError("internal", `could not remove token file ${path}`, { cause: error });
  }
}

// ---------------------------------------------------------------------------
// Refresh lock: `<token_file>.lock`
// ---------------------------------------------------------------------------

export type LockOptions = {
  /** Break a lock whose holder pid is dead once it is older than this. Default 5_000. */
  readonly deadHolderAgeMs?: number;
  /** Break any lock older than this, alive or not. Default 12_000. */
  readonly maxAgeMs?: number;
  /** Give up waiting for the lock after this long. Default 15_000. */
  readonly waitDeadlineMs?: number;
  /** Jittered polling interval bounds. Defaults 50 and 150. */
  readonly pollMinMs?: number;
  readonly pollMaxMs?: number;
  /** Wall clock in epoch ms; lock ages are compared across processes. */
  readonly now?: () => number;
  /** Liveness probe; defaults to `process.kill(pid, 0)`. */
  readonly isPidAlive?: (pid: number) => boolean;
};

export const LOCK_DEFAULTS = {
  deadHolderAgeMs: 5_000,
  maxAgeMs: 12_000,
  waitDeadlineMs: 15_000,
  pollMinMs: 50,
  pollMaxMs: 150,
} as const;

/** Lock payload. `nonce` is an extension that lets the holder recognise its own lock. */
type LockPayload = { readonly pid: number; readonly created_at_ms: number; readonly nonce?: string };

export type HeldLock = {
  readonly path: string;
  release(): Promise<void>;
};

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to another user.
    return errorCode(error) === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseLock(text: string): LockPayload | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null) return undefined;
    const r = value as Record<string, unknown>;
    if (typeof r.pid !== "number" || typeof r.created_at_ms !== "number") return undefined;
    return { pid: r.pid, created_at_ms: r.created_at_ms, ...(typeof r.nonce === "string" ? { nonce: r.nonce } : {}) };
  } catch {
    return undefined;
  }
}

/** Snapshot of an existing lock file, or undefined when it vanished. */
async function inspectLock(path: string): Promise<{ text: string; payload?: LockPayload; mtimeMs: number } | undefined> {
  try {
    const [text, info] = await Promise.all([readFile(path, "utf8"), stat(path)]);
    const payload = parseLock(text);
    return { text, mtimeMs: info.mtimeMs, ...(payload === undefined ? {} : { payload }) };
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Remove a stale lock only if it still holds the content we judged stale.
 * The lock is renamed aside first (atomic), then compared; a lock that another
 * waiter re-created in the meantime is linked back into place.
 */
async function breakLock(path: string, staleText: string): Promise<void> {
  const aside = `${path}.stale.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await rename(path, aside);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return;
    throw error;
  }
  try {
    const moved = await readFile(aside, "utf8");
    if (moved !== staleText) {
      // We moved a fresh lock: restore it unless a third process already locked.
      await link(aside, path).catch(() => undefined);
    }
  } finally {
    await unlink(aside).catch(() => undefined);
  }
}

/**
 * Acquire `<lockPath>` exclusively (`O_CREAT | O_EXCL`, mode 0600, payload
 * `{ pid, created_at_ms }`). Stale locks are broken when the holder pid is dead
 * and the lock is older than `deadHolderAgeMs`, or unconditionally when older
 * than `maxAgeMs`. Waits with jittered polling until `waitDeadlineMs`.
 */
export async function acquireLock(lockPath: string, options: LockOptions = {}): Promise<HeldLock> {
  const now = options.now ?? Date.now;
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const deadHolderAgeMs = options.deadHolderAgeMs ?? LOCK_DEFAULTS.deadHolderAgeMs;
  const maxAgeMs = options.maxAgeMs ?? LOCK_DEFAULTS.maxAgeMs;
  const waitDeadlineMs = options.waitDeadlineMs ?? LOCK_DEFAULTS.waitDeadlineMs;
  const pollMinMs = options.pollMinMs ?? LOCK_DEFAULTS.pollMinMs;
  const pollMaxMs = Math.max(options.pollMaxMs ?? LOCK_DEFAULTS.pollMaxMs, pollMinMs);
  const deadline = now() + waitDeadlineMs;
  await mkdir(dirname(lockPath), { recursive: true, mode: 0o700 });

  for (;;) {
    const payload: LockPayload = { pid: process.pid, created_at_ms: now(), nonce: randomBytes(8).toString("hex") };
    const text = JSON.stringify(payload);
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(text, "utf8");
      } finally {
        await handle.close();
      }
      return { path: lockPath, release: () => releaseLock(lockPath, text) };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        throw new DecideError("internal", `could not create lock ${lockPath}`, { cause: error });
      }
    }

    const existing = await inspectLock(lockPath);
    if (existing === undefined) continue; // Released between our open and read.
    // A lock without a readable payload (holder died mid-write) ages by mtime and counts as dead.
    const createdAt = existing.payload?.created_at_ms ?? existing.mtimeMs;
    const age = now() - createdAt;
    const alive = existing.payload !== undefined && isPidAlive(existing.payload.pid);
    if (age > maxAgeMs || (!alive && age > deadHolderAgeMs)) {
      await breakLock(lockPath, existing.text);
      continue;
    }
    if (now() >= deadline) {
      throw new DecideError(
        "unavailable",
        `timed out after ${waitDeadlineMs} ms waiting for token refresh lock ${lockPath}`,
      );
    }
    await sleep(pollMinMs + Math.random() * (pollMaxMs - pollMinMs));
  }
}

/** Unlink the lock if it is still ours (another waiter may have broken it). */
async function releaseLock(lockPath: string, ownText: string): Promise<void> {
  try {
    const current = await readFile(lockPath, "utf8");
    if (current === ownText) await unlink(lockPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

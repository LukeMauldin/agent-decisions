import { DecideError } from "./errors.ts";
import { sha256Hex } from "./log.ts";
import type { JsonValue } from "./types.ts";

const SEGMENT = /^[A-Za-z0-9_-]+$/;
/** Segments that would reach the prototype chain instead of a plain field. */
const RESERVED_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export type BindSpec = {
  /** Dot path within `state`, e.g. ["evidence", "text"]. */
  readonly path: readonly string[];
  readonly file: string;
};

/** Provenance of one bound file without its local path: all a hosted service ever sees or logs. */
export type BindingMeta = {
  readonly path: string;
  readonly bytes: number;
  /** SHA-256 of the file's raw bytes, so the caller can tie a decision to the exact file it bound. */
  readonly sha256: string;
};

/** Provenance of one bound file, including the local file it came from. */
export type BindRecord = {
  readonly path: string;
  readonly file: string;
  readonly bytes: number;
  /** SHA-256 of the file's raw bytes, so the caller can tie a decision to the exact file it bound. */
  readonly sha256: string;
};

/** Parse `--bind PATH=FILE`. */
export function parseBind(argument: string): BindSpec {
  const separator = argument.indexOf("=");
  if (separator <= 0 || separator === argument.length - 1) {
    throw new DecideError("invalid_input", `--bind expects PATH=FILE; got "${argument}"`);
  }
  const path = argument.slice(0, separator).split(".");
  if (!path.every((segment) => SEGMENT.test(segment) && !RESERVED_SEGMENTS.has(segment))) {
    throw new DecideError(
      "invalid_input",
      `--bind path "${argument.slice(0, separator)}" must be dot-separated [A-Za-z0-9_-] segments, excluding __proto__, constructor, and prototype`,
    );
  }
  return { path, file: argument.slice(separator + 1) };
}

function decodeUtf8(file: string, bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new DecideError("invalid_input", `--bind file ${file} is not valid UTF-8`, { cause: error });
  }
}

type MutableObject = { [key: string]: JsonValue };

function isObject(value: unknown): value is MutableObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Set each bound file's text at its path in `state`. Bindings never overwrite
 * a field the request already supplied. Returns the new state and provenance.
 */
export async function applyBindings(
  state: unknown,
  binds: readonly BindSpec[],
  readFile: (path: string) => Promise<Uint8Array>,
): Promise<{ readonly state: unknown; readonly records: readonly BindRecord[] }> {
  if (binds.length === 0) {
    return { state, records: [] };
  }
  if (state !== undefined && !isObject(state)) {
    throw new DecideError("invalid_input", "--bind requires state to be an object");
  }
  const root: MutableObject = structuredClone(state ?? {}) as MutableObject;
  const records: BindRecord[] = [];
  for (const bind of binds) {
    let bytes: Uint8Array;
    try {
      bytes = await readFile(bind.file);
    } catch (error) {
      throw new DecideError("invalid_input", `cannot read --bind file ${bind.file}`, { cause: error });
    }
    const text = decodeUtf8(bind.file, bytes);
    let node = root;
    for (const segment of bind.path.slice(0, -1)) {
      const next = Object.hasOwn(node, segment) ? node[segment] : undefined;
      if (next === undefined) {
        const created: MutableObject = {};
        node[segment] = created;
        node = created;
      } else if (isObject(next)) {
        node = next;
      } else {
        throw new DecideError("invalid_input", `--bind path ${bind.path.join(".")} crosses a non-object`);
      }
    }
    const leaf = bind.path[bind.path.length - 1] as string;
    if (Object.hasOwn(node, leaf)) {
      throw new DecideError("invalid_input", `--bind would overwrite state.${bind.path.join(".")}`);
    }
    node[leaf] = text;
    records.push({
      path: bind.path.join("."),
      file: bind.file,
      bytes: bytes.byteLength,
      sha256: sha256Hex(bytes),
    });
  }
  return { state: root, records };
}

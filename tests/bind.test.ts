import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { applyBindings, parseBind } from "../src/bind.ts";
import { DecideError } from "../src/errors.ts";

const files: Record<string, Uint8Array> = {
  "note.txt": new TextEncoder().encode("The outage lasted 40 minutes ok.\n"),
  "bad.bin": new Uint8Array([0xff, 0xfe, 0x00]),
};

async function readFile(path: string): Promise<Uint8Array> {
  const bytes = files[path];
  if (bytes === undefined) throw new Error(`ENOENT ${path}`);
  return bytes;
}

async function category(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof DecideError) return error.category;
    throw error;
  }
  throw new Error("expected a DecideError");
}

describe("parseBind", () => {
  test("splits a dotted path from the file", () => {
    expect(parseBind("evidence.note=note.txt")).toEqual({ path: ["evidence", "note"], file: "note.txt" });
  });

  test("keeps '=' inside the file name", () => {
    expect(parseBind("a=dir/x=y.txt").file).toBe("dir/x=y.txt");
  });

  test("rejects malformed arguments", () => {
    expect(() => parseBind("evidence.note")).toThrow(DecideError);
    expect(() => parseBind("=file")).toThrow(DecideError);
    expect(() => parseBind("evidence..note=f")).toThrow(DecideError);
  });

  test("rejects segments that reach the prototype chain", () => {
    expect(() => parseBind("__proto__.x=f")).toThrow(DecideError);
    expect(() => parseBind("a.constructor=f")).toThrow(DecideError);
    expect(() => parseBind("prototype=f")).toThrow(DecideError);
  });
});

describe("applyBindings", () => {
  test("creates nested fields and records the raw-byte digest", async () => {
    const { state, records } = await applyBindings({ mode: "write" }, [parseBind("evidence.note=note.txt")], readFile);
    expect(state).toEqual({ mode: "write", evidence: { note: "The outage lasted 40 minutes ok.\n" } });
    const expected = createHash("sha256").update(files["note.txt"] as Uint8Array).digest("hex");
    expect(records).toEqual([{ path: "evidence.note", file: "note.txt", bytes: 33, sha256: expected }]);
  });

  test("creates state when the request omitted it", async () => {
    const { state } = await applyBindings(undefined, [parseBind("note=note.txt")], readFile);
    expect(state).toEqual({ note: "The outage lasted 40 minutes ok.\n" });
  });

  test("does not mutate the caller's state", async () => {
    const original = { evidence: {} };
    await applyBindings(original, [parseBind("evidence.note=note.txt")], readFile);
    expect(original).toEqual({ evidence: {} });
  });

  test("refuses to overwrite, cross scalars, or bind into non-object state", async () => {
    expect(await category(applyBindings({ note: "x" }, [parseBind("note=note.txt")], readFile))).toBe("invalid_input");
    expect(await category(applyBindings({ a: 1 }, [parseBind("a.b=note.txt")], readFile))).toBe("invalid_input");
    expect(await category(applyBindings("text", [parseBind("a=note.txt")], readFile))).toBe("invalid_input");
  });

  test("rejects unreadable and non-UTF-8 files", async () => {
    expect(await category(applyBindings({}, [parseBind("a=missing.txt")], readFile))).toBe("invalid_input");
    expect(await category(applyBindings({}, [parseBind("a=bad.bin")], readFile))).toBe("invalid_input");
  });
});

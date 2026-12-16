import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileRecorder, parseJsonl, pruneOld, ROTATE_BYTES, UNROUTED } from "../src/file-recorder.ts";
import { canonicalJson, type LogEntry } from "../src/log.ts";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "decide-log-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function entry(org: string | null, ts = "2026-10-08T12:00:00.000Z"): LogEntry {
  return {
    ts,
    decision_id: "0199c4a2-5b1e-7c3d-8e4f-0123456789ab",
    role: "primary",
    org,
    set: null,
    provider: "fake",
    model: "fake-1",
    outcome: null,
    shadow: false,
    answers: {},
    timing_ms: 5,
    error_category: null,
    outcome_unknown: false,
    request_sha256: "a".repeat(64),
    bindings: [],
  };
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

describe("canonicalJson", () => {
  test("sorts keys at every level and drops undefined", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined } })).toBe(
      '{"a":{"d":[3,{"y":2,"z":1}]},"b":1}',
    );
  });
});

describe("parseJsonl", () => {
  test("parses empty, blank, whitespace-only, and valid JSONL inputs", () => {
    expect(parseJsonl("")).toEqual([]);
    expect(parseJsonl(new Uint8Array())).toEqual([]);
    expect(parseJsonl("   \n\t\r\n  ")).toEqual([]);
    expect(parseJsonl<{ a: number }>('{"a":1}\n   \n\n{"a":2}\n')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(parseJsonl<{ a: number }>(new TextEncoder().encode('{"a":1}\n{"a":2}'))).toEqual([{ a: 1 }, { a: 2 }]);
  });

  test("rejects malformed and truncated JSONL lines", () => {
    expect(() => parseJsonl('{"a":1}\n{bad}\n')).toThrow(SyntaxError);
    expect(() => parseJsonl('{"a":1}\n{"a":')).toThrow(SyntaxError);
  });
});

describe("fileRecorder", () => {
  test("appends one line per call in a private per-organization directory", async () => {
    const recorder = fileRecorder(dir);
    await recorder.log(entry("acme"));
    await recorder.log(entry("acme"));
    const file = join(dir, "acme", "decisions.jsonl");
    const lines = readFileSync(file, "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0] as string).org).toBe("acme");
    expect(mode(dir)).toBe(0o700);
    expect(mode(join(dir, "acme"))).toBe(0o700);
    expect(mode(file)).toBe(0o600);
  });

  test("logs unrouted calls separately", async () => {
    await fileRecorder(dir).log(entry(null));
    expect(readdirSync(join(dir, UNROUTED))).toContain("decisions.jsonl");
  });

  test("rotates the log once it would exceed the size limit", async () => {
    mkdirSync(join(dir, "beta"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "beta", "decisions.jsonl"), "x".repeat(ROTATE_BYTES - 10));
    await fileRecorder(dir).log(entry("beta"));
    const names = readdirSync(join(dir, "beta")).sort();
    expect(names).toEqual(["decisions-20261008T120000Z.jsonl", "decisions.jsonl"]);
    expect(readFileSync(join(dir, "beta", "decisions.jsonl"), "utf8").split("\n")).toHaveLength(2);
  });

  test("writes captures with private permissions", async () => {
    const path = await fileRecorder(dir).capture("beta", { request: { state: "s" } }, new Date("2026-10-08T12:00:00Z"));
    expect(path.startsWith(join(dir, "beta", "captures"))).toBe(true);
    expect(mode(path)).toBe(0o600);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ request: { state: "s" } });
  });
});

describe("fileRecorder path safety", () => {
  test("refuses organization names that are not valid org names, writing nothing", async () => {
    const state = join(dir, "state");
    const recorder = fileRecorder(state);
    for (const org of ["../escape", "/abs", "a/b", "..", "Upper", ""]) {
      await expect(recorder.log(entry(org))).rejects.toThrow("not a valid organization name");
      await expect(recorder.feedback({ ts: "2026-10-08T12:00:00.000Z", org, decision_id: "x", expected: "proceed" })).rejects.toThrow();
      await expect(recorder.capture(org, {}, new Date())).rejects.toThrow();
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  test("pruning follows the local clock, never an entry's timestamp", async () => {
    const org = join(dir, "acme");
    mkdirSync(org, { recursive: true, mode: 0o700 });
    const rotated = join(org, "decisions-20261201T000000Z.jsonl");
    writeFileSync(rotated, "x");
    await fileRecorder(dir, { now: () => new Date("2026-12-16T00:00:00Z") }).log(entry("acme", "2999-01-01T00:00:00.000Z"));
    expect(readdirSync(org).sort()).toEqual(["decisions-20261201T000000Z.jsonl", "decisions.jsonl"]);
  });
});

describe("orgsForDecision", () => {
  test("finds the organization in current and rotated logs, ignoring unrouted calls", async () => {
    const recorder = fileRecorder(dir);
    await recorder.log(entry("beta"));
    mkdirSync(join(dir, "acme"), { recursive: true });
    writeFileSync(join(dir, "acme", "decisions-20261001T000000Z.jsonl"), `${JSON.stringify({ ...entry("acme"), decision_id: "other" })}\n`);
    await recorder.log({ ...entry(null), decision_id: "unrouted" });
    expect(await recorder.orgsForDecision("0199c4a2-5b1e-7c3d-8e4f-0123456789ab")).toEqual(["beta"]);
    expect(await recorder.orgsForDecision("other")).toEqual(["acme"]);
    expect(await recorder.orgsForDecision("unrouted")).toEqual([]);
  });
});

describe("lookupDecision", () => {
  test("tolerates whitespace-only log lines and ignores top-level files in stateDir", async () => {
    const recorder = fileRecorder(dir);
    const target = entry("acme");
    mkdirSync(join(dir, "acme"), { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, "retune-report.md"), "# local report\n");
    writeFileSync(join(dir, "acme", "decisions.jsonl"), `\n   \n${JSON.stringify(target)}\n  \t \n`);
    const found = await recorder.lookupDecision?.(target.decision_id);
    expect(found).toEqual([target]);
    expect(await recorder.orgsForDecision(target.decision_id)).toEqual(["acme"]);
  });
});

describe("pruneOld", () => {
  test("deletes rotated logs and captures older than 90 days, keeping the live log", async () => {
    const org = join(dir, "acme");
    mkdirSync(join(org, "captures"), { recursive: true });
    const old = new Date("2026-06-01T00:00:00Z");
    const files = {
      live: join(org, "decisions.jsonl"),
      oldRotated: join(org, "decisions-20260601T000000Z.jsonl"),
      newRotated: join(org, "decisions-20261001T000000Z.jsonl"),
      oldCapture: join(org, "captures", "20260601T000000Z-abc.json"),
      unrelated: join(org, "notes.txt"),
    };
    for (const path of Object.values(files)) writeFileSync(path, "x");
    for (const path of [files.live, files.oldRotated, files.oldCapture, files.unrelated]) utimesSync(path, old, old);
    await pruneOld(org, new Date("2026-10-08T00:00:00Z"));
    const remaining = [...readdirSync(org), ...readdirSync(join(org, "captures"))].sort();
    expect(remaining).toEqual(["captures", "decisions-20261001T000000Z.jsonl", "decisions.jsonl", "notes.txt"]);
  });
});

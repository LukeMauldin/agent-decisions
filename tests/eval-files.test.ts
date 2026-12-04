import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CliDeps } from "../src/cli.ts";
import type { LogEntry, Recorder } from "../src/log.ts";
import { FakeProvider, type FakeStep } from "../src/providers/fake.ts";

let root: string;
let templatePath: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "decide-eval-files-"));
  mkdirSync(join(root, "refs"), { recursive: true });
  mkdirSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "a.md"), "Clean portable guidance.", "utf8");
  writeFileSync(join(root, "refs", "b.md"), "Second file content.", "utf8");
  writeFileSync(join(root, ".git", "ignored.md"), "Should never be scanned.", "utf8");
  writeFileSync(join(root, "binary.bin"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
  writeFileSync(join(root, "huge.md"), "x".repeat(500), "utf8");
  symlinkSync(join(root, "a.md"), join(root, "link.md"));
  templatePath = join(root, "template.json");
  writeFileSync(
    templatePath,
    JSON.stringify({
      schema_version: 2,
      state: { policy: "portable" },
      questions: {
        ok: { type: "predicate", question: "Is state.excerpt portable?" },
      },
    }),
    "utf8",
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function makeDeps(steps: FakeStep[], extra: Partial<CliDeps> = {}) {
  let out = "";
  let err = "";
  const logs: LogEntry[] = [];
  let seq = 0;
  const provider = new FakeProvider(steps);
  const recorder: Recorder = {
    log: async (entry) => {
      logs.push(entry);
    },
    capture: async () => "capture.json",
    feedback: async () => {},
    orgsForDecision: async () => [],
  };
  const deps: CliDeps = {
    readStdin: async () => new Uint8Array(),
    readFile: async (path) => new Uint8Array(readFileSync(path)),
    write: (text) => {
      out += text;
    },
    writeError: (text) => {
      err += text;
    },
    loadRouter: async () => async () => ({ org: "work", provider, model: "fake-1", reason: "--org" }),
    recorder,
    now: () => 100,
    clock: () => new Date("2026-12-04T00:00:00Z"),
    newId: () => `01960000-0000-7000-8000-${String(++seq).padStart(12, "0")}`,
    cwd: root,
    ...extra,
  };
  return { deps, getOut: () => out, getErr: () => err, logs, provider };
}

describe("decide eval-files", () => {
  test("evaluates discovered files via --root/--include, skipping symlinks, .git, binary, and oversized files", async () => {
    const { deps, getOut, logs, provider } = makeDeps([
      { kind: "answers", answers: { ok: { type: "noul", probability: 0.95 } }, usage: { input_tokens: 100, output_tokens: 0 } },
      { kind: "answers", answers: { ok: { type: "noul", probability: 0.2 } }, usage: { input_tokens: 120, output_tokens: 0 } },
    ]);
    const code = await main(
      [
        "eval-files",
        "--request",
        templatePath,
        "--bind-field",
        "excerpt",
        "--path-field",
        "source",
        "--root",
        root,
        "--include",
        "**/*.md",
        "--include",
        "binary.bin",
        "--max-file-bytes",
        "200",
        "--concurrency",
        "1",
      ],
      deps,
    );
    expect(code).toBe(0);
    const summary = JSON.parse(getOut());
    expect(summary.kind).toBe("eval-files");
    expect(summary.counts).toEqual({
      total: 5,
      answered: 2,
      proceed: 0,
      escalate: 0,
      unresolved: 0,
      skipped: 3,
    });
    expect(summary.usage_total).toEqual({ input_tokens: 220, output_tokens: 0 });
    expect(summary.results.map((r: { file: string }) => r.file)).toEqual(["a.md", "refs/b.md"]);
    expect(summary.skipped.map((s: { file: string }) => s.file).sort()).toEqual(["binary.bin", "huge.md", "link.md"]);
    expect(logs.length).toBe(2);
    expect(provider.requests[0]?.state).toEqual({ policy: "portable", excerpt: "Clean portable guidance.", source: "a.md" });
  });

  test("isolates per-file failures and returns exit 5 while retaining answered results", async () => {
    const { deps, getOut } = makeDeps([
      { kind: "answers", answers: { ok: { type: "noul", probability: 0.9 } } },
      { kind: "error", category: "unavailable", message: "rate limited" },
    ]);
    const code = await main(
      [
        "eval-files",
        "--request",
        templatePath,
        "--bind-field",
        "excerpt",
        "--concurrency",
        "1",
        join(root, "a.md"),
        join(root, "refs", "b.md"),
      ],
      deps,
    );
    expect(code).toBe(5);
    const summary = JSON.parse(getOut());
    expect(summary.counts.answered).toBe(1);
    expect(summary.counts.unresolved).toBe(1);
    expect(summary.results[0].status).toBe("answered");
    expect(summary.results[1].status).toBe("unresolved");
    expect(summary.results[1].error.category).toBe("unavailable");
  });

  test("validates all files offline on --dry-run without calling the provider", async () => {
    const { deps, getOut, provider } = makeDeps([]);
    const code = await main(
      [
        "eval-files",
        "--request",
        templatePath,
        "--bind-field",
        "excerpt",
        "--dry-run",
        join(root, "a.md"),
        join(root, "refs", "b.md"),
      ],
      deps,
    );
    expect(code).toBe(0);
    const summary = JSON.parse(getOut());
    expect(summary.dry_run).toBe(true);
    expect(summary.counts.answered).toBe(2);
    expect(provider.requests.length).toBe(0);
  });

  test("supports eval-files --help without minting decision IDs", async () => {
    const { deps, getOut } = makeDeps([]);
    expect(await main(["eval-files", "--help"], deps)).toBe(0);
    expect(getOut()).toContain("eval-files options:");
  });

  test("returns invalid_input (exit 2) when --request file is missing", async () => {
    const { deps, getOut } = makeDeps([]);
    const code = await main(["eval-files", "--request", join(root, "does-not-exist.json"), join(root, "a.md")], deps);
    expect(code).toBe(2);
    expect(JSON.parse(getOut()).error.category).toBe("invalid_input");
  });

  test("skips --include globs that escape --root", async () => {
    const { deps, getOut } = makeDeps([]);
    const code = await main(
      [
        "eval-files",
        "--request",
        templatePath,
        "--bind-field",
        "excerpt",
        "--root",
        join(root, "refs"),
        "--include",
        "../*.md",
        "--dry-run",
      ],
      deps,
    );
    expect(code).toBe(0);
    const summary = JSON.parse(getOut());
    expect(summary.counts.answered).toBe(0);
    expect(summary.counts.skipped).toBeGreaterThan(0);
    expect(summary.skipped.some((s: { reason: string }) => s.reason === "outside_root")).toBe(true);
  });
});

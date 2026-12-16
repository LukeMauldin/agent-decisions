/**
 * Declarations for `agent-decisions/core` (package export `"./core"`, condition
 * `types`). Consumers type-check against `types/` instead of `src/`, so their
 * own compiler flags (for example `noPropertyAccessFromIndexSignature`) never
 * apply to this package's sources.
 *
 *   bun scripts/types.ts          regenerate types/ from src/core.ts
 *   bun scripts/types.ts --check  regenerate into a temporary directory and
 *                                 fail if it differs from the committed types/
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const repo = resolve(import.meta.dir, "..");
const committed = join(repo, "types");
const tsc = join(repo, "node_modules", "typescript", "bin", "tsc");

function emit(outDir: string): void {
  rmSync(outDir, { recursive: true, force: true });
  const result = spawnSync("node", [tsc, "-p", join(repo, "tsconfig.types.json"), "--outDir", outDir], {
    cwd: repo,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`tsc exited with status ${result.status ?? result.signal}`);
}

function tree(root: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(relative(root, path), readFileSync(path, "utf8"));
    }
  };
  try {
    walk(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return files;
}

function check(): boolean {
  const scratch = mkdtempSync(join(tmpdir(), "agent-decisions-types-"));
  try {
    const fresh = join(scratch, "types");
    emit(fresh);
    const want = tree(fresh);
    const have = tree(committed);
    const drift = [...new Set([...want.keys(), ...have.keys()])]
      .sort()
      .filter((file) => want.get(file) !== have.get(file))
      .map((file) => `${!have.has(file) ? "missing" : !want.has(file) ? "stale" : "differs"}: types/${file}`);
    if (drift.length > 0) {
      console.error(`types/ is out of date with src/ (run \`bun run build:types\`):\n${drift.join("\n")}`);
      return false;
    }
    console.log(`check:types: OK (${want.size} declaration files)`);
    return true;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv.includes("--check")) {
  if (!check()) process.exitCode = 1;
} else {
  emit(committed);
}

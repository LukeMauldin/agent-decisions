import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

/**
 * agent-decisions/core must run on Node.js without Bun globals or filesystem
 * access. Walk every module reachable from src/core.ts and reject `Bun.`
 * usage and `node:fs` imports, so a new import cannot silently break hosted
 * services.
 */
const repo = resolve(import.meta.dir, "..");
const SPECIFIER = /(?:\bimport|\bexport)\s[^;]*?\bfrom\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']\s*\)|\bimport\s*["']([^"']+)["']/g;

function reachable(entry: string): Map<string, string> {
  const seen = new Map<string, string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop() as string;
    if (seen.has(file)) continue;
    const source = readFileSync(file, "utf8");
    seen.set(file, source);
    for (const match of source.matchAll(SPECIFIER)) {
      const specifier = (match[1] ?? match[2] ?? match[3]) as string;
      if (specifier.startsWith(".") && specifier.endsWith(".ts")) queue.push(join(dirname(file), specifier));
    }
  }
  return seen;
}

/** Drop block and line comments so prose that mentions Bun does not count as use. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`\\])\/\/.*$/gm, "$1");
}

function specifiers(source: string): string[] {
  return [...source.matchAll(SPECIFIER)].map((match) => (match[1] ?? match[2] ?? match[3]) as string);
}

describe("agent-decisions/core import graph", () => {
  const graph = reachable(join(repo, "src/core.ts"));
  const files = [...graph.keys()].map((file) => relative(repo, file)).sort();

  test("includes the service and excludes CLI-only modules", () => {
    expect(files).toContain("src/service.ts");
    expect(files).toContain("src/route-core.ts");
    expect(files).toContain("src/toml.ts");
    for (const cliOnly of ["src/cli.ts", "src/file-recorder.ts", "src/set-file.ts", "src/config-file.ts", "src/route.ts", "src/keys.ts", "src/eval-files.ts"]) {
      expect(files).not.toContain(cliOnly);
    }
  });

  test.each([...graph.entries()].map(([file, source]) => [relative(repo, file), source]))(
    "%s uses no Bun globals and no node:fs",
    (_file, source) => {
      const code = withoutComments(source);
      expect(code.split("\n").filter((line) => /\bBun\s*[.[]/.test(line))).toEqual([]);
      const forbidden = specifiers(code).filter((s) => s === "fs" || s.startsWith("fs/") || s === "node:fs" || s.startsWith("node:fs/") || s === "bun" || s.startsWith("bun:"));
      expect(forbidden).toEqual([]);
    },
  );
});

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { parseToml, TomlError } from "../src/toml.ts";

const repo = resolve(import.meta.dir, "..");

function tomlFilesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === ".git") continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...tomlFilesUnder(path));
    else if (name.endsWith(".toml")) found.push(path);
  }
  return found.sort();
}

function expectParity(source: string): void {
  expect(parseToml(source) as unknown).toEqual(Bun.TOML.parse(source));
}

const bundled = [join(repo, "config.example.toml"), ...tomlFilesUnder(join(repo, "tests/fixtures"))];

describe("parseToml parity with Bun.TOML.parse", () => {
  test("covers the bundled fixtures, including a production set", () => {
    const names = bundled.map((path) => relative(repo, path));
    expect(names).toContain("config.example.toml");
    expect(names).toContain("tests/fixtures/sets/session-candidate/set.toml");
    expect(names).toContain("tests/fixtures/toml/syntax-coverage.toml");
  });

  test.each(bundled.map((path) => [relative(repo, path), path]))("%s", (_name, path) => {
    expectParity(readFileSync(path, "utf8"));
  });

  // Production set.toml/profiles.toml files from a skills checkout. Most are
  // organization-specific, so they are read in place rather than copied:
  // point AGENT_DECISIONS_PARITY_DIR at the checkout's skills/ directory, or
  // keep a sibling mauldin-skills checkout. Skipped when neither exists.
  const parityDir = process.env.AGENT_DECISIONS_PARITY_DIR ?? resolve(repo, "../mauldin-skills/skills");
  const production = tomlFilesUnder(parityDir).filter((path) => /\/sets\/[^/]+\/[^/]+\/(set|profiles)\.toml$/.test(path));
  test.skipIf(production.length === 0).each(production.map((path) => [relative(parityDir, path), path]))(
    "production %s",
    (_name, path) => {
      expectParity(readFileSync(path, "utf8"));
    },
  );

  test("matches on configs with remote and mixed organizations", () => {
    expectParity(`
[orgs.hosted]
mode = "remote"
url = "https://decisions.example.com"
token_file = "~/.config/agent-decisions/tokens/hosted/token.json"
paths = ["~/code/example", "~/code/worktrees/example"]

[orgs.local]
default_provider = "jev"
shadow_providers = ["openai"]
paths = ["~/code/other"]

[orgs.local.providers.jev]
model = "jev-1.14.0"
key_file = "~/.config/agent-decisions/keys/local-typesafe.key"

[orgs.local.providers.openai]
model = "gpt-6-luna"
key_file = "~/.config/agent-decisions/keys/local-openai.key"
`);
  });

  test.each([
    ["empty document", ""],
    ["only comments", "# a\n\n   # b\n"],
    ["whitespace around dots", 'a . b . "c" = 1'],
    ["nested inline tables", "point = { x = { y = { z = 1 } } }"],
    ["array of inline tables", 'points = [ { x = 1 }, { x = 2, y = "two" } ]'],
    ["unicode bare-string content", 'emoji = "naïve café 日本"'],
    ["zero forms", "a = 0\nb = +0\nc = -0\nd = 0.0\ne = 0e0"],
    ["nan", "n = nan\nm = -nan"],
    ["table after array of tables", "[[a]]\nx = 1\n[b]\ny = 2"],
    ["bom", "\ufeffkey = 1"],
    ["TOML 1.1 inline table with newlines, comment, and trailing comma", "a = {\n  b = 1, # note\n  c = 2,\n}"],
    ["empty inline table with whitespace", "a = {  }"],
  ])("matches on %s", (_name, source) => {
    expectParity(source);
  });
});

describe("parseToml errors", () => {
  test.each([
    ["missing value", "a = "],
    ["double equals", "a = = 1"],
    ["duplicate key", "a = 1\na = 2"],
    ["duplicate table", "[a]\n[a]"],
    ["table redefines dotted keys", "[fruit]\napple.color = 'red'\n[fruit.apple]"],
    ["extend inline table", "a = { b = 1 }\na.c = 2"],
    ["extend inline table with header", "a = { b = 1 }\n[a.c]"],
    ["static array as array of tables", "a = []\n[[a]]"],
    ["unterminated string", 'a = "abc'],
    ["newline in basic string", 'a = "ab\nc"'],
    ["bad escape", 'a = "\\q"'],
    ["surrogate escape", 'a = "\\uD800"'],
    ["leading zero", "a = 01"],
    ["trailing dot", "a = 1."],
    ["two values on a line", "a = 1 b = 2"],
    ["unclosed array", "a = [1, 2"],
    ["bare key with space", "a b = 1"],
    ["control character", "a = \"\u0001\""],
    ["too many closing quotes", 'a = """x""""""'],
  ])("rejects %s, as Bun does", (_name, source) => {
    expect(() => Bun.TOML.parse(source)).toThrow();
    expect(() => parseToml(source)).toThrow(TomlError);
  });

  test("rejects dates, which agent-decisions files never use", () => {
    expect(() => parseToml("d = 2026-12-16")).toThrow("dates and times are not supported");
    expect(() => parseToml("t = 07:32:00")).toThrow("dates and times are not supported");
  });

  test("reports line and column", () => {
    try {
      parseToml('a = 1\nb = "x\n');
      throw new Error("expected a TomlError");
    } catch (error) {
      expect(error).toBeInstanceOf(TomlError);
      expect((error as TomlError).line).toBe(2);
    }
  });

  test("never pollutes prototypes", () => {
    const parsed = parseToml('__proto__ = { polluted = true }\n[constructor]\nx = 1') as Record<string, unknown>;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
  });
});

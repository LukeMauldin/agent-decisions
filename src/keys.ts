import { homedir } from "node:os";
import { DecideError } from "./errors.ts";

/** Expand a leading "~/" (Bun does not). */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
}

/**
 * Read an API key from a file, trimming surrounding whitespace. The key is
 * never included in an error message.
 */
export async function readKeyFile(
  path: string,
  readText: (path: string) => Promise<string> = (p) => Bun.file(p).text(),
): Promise<string> {
  const resolved = expandHome(path);
  let text: string;
  try {
    text = await readText(resolved);
  } catch (error) {
    throw new DecideError("policy", `cannot read key file ${resolved}`, { cause: error });
  }
  const key = text.trim();
  if (key === "" || /\s/.test(key)) {
    throw new DecideError("policy", `key file ${resolved} must contain exactly one token`);
  }
  return key;
}

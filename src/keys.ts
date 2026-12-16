import { readFile } from "node:fs/promises";
import { DecideError } from "./errors.ts";
import { expandHome } from "./home.ts";

export { expandHome };

/**
 * Read an API key from a file, trimming surrounding whitespace. The key is
 * never included in an error message.
 */
export async function readKeyFile(
  path: string,
  readText: (path: string) => Promise<string> = (p) => readFile(p, "utf8"),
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

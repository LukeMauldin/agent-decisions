import { readFile } from "node:fs/promises";
import { parseConfig, type Config } from "./config.ts";
import { DecideError } from "./errors.ts";

/** Read and parse a config file (CLI only; hosted services build Config in memory). */
export async function loadConfig(path: string): Promise<Config> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch (error) {
    throw new DecideError("policy", `config: cannot read ${path}`, { cause: error });
  }
  return parseConfig(source);
}

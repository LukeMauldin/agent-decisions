import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DecideError } from "./errors.ts";
import { parseSetSource, parseSetToml, type QuestionSet, type SetSourceLabels } from "./sets.ts";

/** The profiles file that belongs to a set file. */
export function profilesPathFor(setFile: string): string {
  return join(dirname(setFile), "profiles.toml");
}

/** The text of a set file and the profiles.toml beside it, with the paths as labels. */
export type SetSources = {
  readonly setToml: string;
  readonly profilesToml: string;
  readonly labels: SetSourceLabels;
};

async function readText(path: string, read: (path: string) => Promise<string>): Promise<string> {
  try {
    return await read(path);
  } catch (error) {
    throw new DecideError("invalid_input", `cannot read ${path}`, { cause: error });
  }
}

/**
 * Read a set file and its profiles.toml. set.toml is syntax-checked before
 * profiles.toml is read, so errors surface in the same order as loadSetFile.
 */
export async function readSetSources(
  setFile: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<SetSources> {
  const profilesFile = profilesPathFor(setFile);
  const setToml = await readText(setFile, read);
  parseSetSource(setToml, setFile);
  const profilesToml = await readText(profilesFile, read);
  return { setToml, profilesToml, labels: { set: setFile, profiles: profilesFile } };
}

/** Load a set file and the profiles.toml beside it. */
export async function loadSetFile(
  setFile: string,
  read: (path: string) => Promise<string> = (path) => readFile(path, "utf8"),
): Promise<QuestionSet> {
  const sources = await readSetSources(setFile, read);
  return parseSetToml(sources.setToml, sources.profilesToml, sources.labels);
}

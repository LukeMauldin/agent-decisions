import { homedir } from "node:os";

/** Expand a leading "~/" (Bun does not). */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  return path.startsWith("~/") ? `${home}${path.slice(1)}` : path;
}

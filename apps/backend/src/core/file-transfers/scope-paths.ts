import path from "node:path";

import { validateRelativeFilePath } from "../path-safety.js";
import { fatal } from "./errors.js";

/** The paths of a transfer: relative to a scope, `/` between the parts, never Git metadata. */

function isGitPath(relativePath: string): boolean {
  return relativePath.split(/[\\/]/).some((part) => part.toLowerCase() === ".git");
}

/** A path inside the scope, with `/` between its parts. */
export function scopePath(value: string): string {
  let safe: string;
  try {
    safe = validateRelativeFilePath(value.replace(/\/+$/, ""), "file path");
  } catch (error) {
    throw fatal("invalid-path", error instanceof Error ? error.message : "Invalid file path.");
  }
  if (isGitPath(safe)) throw fatal("git-metadata", "Git metadata cannot be transferred.");
  return safe.split(path.sep).join("/");
}

/**
 * Whether a path found on a disk can be one of a transfer as it is. A name
 * may hold a line break or a backslash, which no path of a transfer has.
 */
export function transferable(found: string): boolean {
  try {
    return scopePath(found) === found;
  } catch {
    return false;
  }
}

/** The folders from the real root to a real path below it. */
export function inside(root: string, target: string): string[] {
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
    throw fatal("outside-scope", "The file path leaves its scope.");
  if (isGitPath(relative)) throw fatal("git-metadata", "Git metadata cannot be transferred.");
  return relative.split(path.sep).filter(Boolean);
}

import { GIT_FSMONITOR_DISABLED_ARGS, LOCK_FREE_GIT_READ_ARGS } from "./fsmonitor.js";

/** The subcommand and its arguments, for a fake Git that is handed a guarded read. */
export function withoutGitReadFlags(args: readonly string[]): string[] {
  let rest = [...args];
  for (const flags of [GIT_FSMONITOR_DISABLED_ARGS, LOCK_FREE_GIT_READ_ARGS]) {
    if (flags.every((flag, index) => rest[index] === flag)) rest = rest.slice(flags.length);
  }
  return rest;
}

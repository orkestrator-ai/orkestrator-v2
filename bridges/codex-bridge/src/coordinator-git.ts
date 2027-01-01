/**
 * The Git a coordinator's commands run on macOS.
 *
 * `/usr/bin/git` is a stand-in there: it asks Xcode where the real Git is and
 * keeps the answer in a cache file. The coordinator's sandbox refuses that
 * file, so every command repeated the lookup, which takes seconds with the full
 * Xcode. With only the Command Line Tools selected the lookup fails altogether,
 * because the sandbox hides them. So the bridge finds the real Git once,
 * outside the sandbox, and `codexAppServerConfigOverrides` puts its folder
 * first in the commands' `PATH`.
 */
import { execFileSync } from "node:child_process";
import {
  accessSync,
  constants,
  mkdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { BRIDGE_ATTACHMENT_ROOT_ENV, isCoordinatorReadOnlyEnvironment } from "./codex-config.js";

/** It normally answers in milliseconds; the bridge's start waits for it. */
const XCODE_SELECT_TIMEOUT_MS = 2_000;

/** Codex's `:minimal` read set holds `/Applications`, and not `/Library/Developer`. */
const SANDBOX_READABLE_APPLICATIONS = "/Applications/";

/** Where the launcher lives below the conversation's attachment directory. */
const LAUNCHER_DIRECTORY = ".orkestrator-git";

export interface CoordinatorGit {
  /** The folder to put first in the commands' `PATH`. */
  directory: string;
  /** The folder holds a launcher, because the sandbox hides Git's own folder. */
  launcher: boolean;
}

/**
 * `xcode-select -p`, and not `xcrun --find git`: on a Mac without developer
 * tools `xcrun` opens the dialog that offers to install them.
 */
function selectedDeveloperDirectory(env: NodeJS.ProcessEnv): string {
  return execFileSync("/usr/bin/xcode-select", ["-p"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: XCODE_SELECT_TIMEOUT_MS,
    killSignal: "SIGKILL",
  }).trim();
}

/**
 * A shell skips a Git it may not look at, but the sandbox still lets it run
 * one. The launcher names that Git by its path. It goes in the conversation's
 * attachment directory, which commands can already read and cannot write, so
 * the profile needs no new grant. Written beside and renamed, because a command
 * of an earlier bridge may be running it.
 */
function writeLauncher(attachmentRoot: string, git: string): string {
  const directory = join(attachmentRoot, LAUNCHER_DIRECTORY);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const pending = join(directory, `git.${process.pid}`);
  writeFileSync(pending, `#!/bin/sh\nexec '${git.replaceAll("'", `'\\''`)}' "$@"\n`, {
    mode: 0o700,
  });
  renameSync(pending, join(directory, "git"));
  return directory;
}

/**
 * The selected developer tools' own Git for a coordinator on macOS. Undefined
 * for any other session or platform, and when there is no such Git or it cannot
 * be found in time: the commands then keep the `PATH` they had.
 */
export function findCoordinatorGit(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    platform?: NodeJS.Platform;
    developerDirectory?: (env: NodeJS.ProcessEnv) => string;
  } = {},
): CoordinatorGit | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  if (!isCoordinatorReadOnlyEnvironment(env)) return undefined;
  try {
    const selected = (options.developerDirectory ?? selectedDeveloperDirectory)(env);
    if (!isAbsolute(selected)) return undefined;
    const git = join(selected, "usr", "bin", "git");
    accessSync(git, constants.X_OK);
    const real = realpathSync(git);
    if (!statSync(real).isFile()) return undefined;
    if (real.startsWith(SANDBOX_READABLE_APPLICATIONS)) {
      return { directory: dirname(real), launcher: false };
    }
    const attachmentRoot = env[BRIDGE_ATTACHMENT_ROOT_ENV]?.trim();
    if (!attachmentRoot || !isAbsolute(attachmentRoot)) return undefined;
    return { directory: writeLauncher(attachmentRoot, real), launcher: true };
  } catch {
    return undefined;
  }
}

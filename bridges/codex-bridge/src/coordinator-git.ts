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
import { randomUUID } from "node:crypto";
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { COORDINATOR_PROTECTED_DATA_DIR_ENV } from "@orkestrator/protocol/coordinator";
import { BRIDGE_ATTACHMENT_ROOT_ENV, isCoordinatorReadOnlyEnvironment } from "./codex-config.js";

/** It normally answers in milliseconds; the bridge's start waits for it. */
const XCODE_SELECT_TIMEOUT_MS = 2_000;

/** Codex's `:minimal` read set holds `/Applications`, and not `/Library/Developer`. */
const SANDBOX_READABLE_APPLICATIONS = "/Applications";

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
function selectedDeveloperDirectory(
  env: NodeJS.ProcessEnv,
  command = "/usr/bin/xcode-select",
  timeout = XCODE_SELECT_TIMEOUT_MS,
): string {
  return execFileSync(command, ["-p"], {
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout,
    killSignal: "SIGKILL",
  }).trim();
}

/** Throws unless `directory` is a folder itself, and not a link to one. */
function assertOwnDirectory(directory: string): void {
  if (!lstatSync(directory).isDirectory()) throw new Error("Not a folder");
}

/**
 * The bridge writes outside the sandbox, so a link in the attachment path would
 * send the launcher somewhere else. Links above the data directory are the
 * user's own. Without that directory only the last folder can be checked.
 */
function assertUnlinkedAttachmentRoot(attachmentRoot: string, dataDirectory?: string): void {
  assertOwnDirectory(attachmentRoot);
  if (!dataDirectory || !isAbsolute(dataDirectory)) return;
  const below = relative(dataDirectory, attachmentRoot);
  if (below === ".." || below.startsWith(`..${sep}`) || isAbsolute(below)) return;
  if (realpathSync(attachmentRoot) !== join(realpathSync(dataDirectory), below)) {
    throw new Error("The attachment directory is reached through a link");
  }
}

/**
 * A shell skips a Git it may not look at, but the sandbox still lets it run
 * one. The launcher names that Git by its path. It goes in the conversation's
 * attachment directory, which commands can already read and cannot write, so
 * the profile needs no new grant. Written beside and renamed, because a command
 * of an earlier bridge may be running it. Throws rather than follow a link: the
 * new file is created exclusively, and the rename replaces a link named `git`.
 */
function writeLauncher(attachmentRoot: string, git: string): string {
  const directory = join(attachmentRoot, LAUNCHER_DIRECTORY);
  try {
    mkdirSync(directory, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  assertOwnDirectory(directory);
  const pending = join(directory, `git.${randomUUID()}`);
  try {
    writeFileSync(pending, `#!/bin/sh\nexec '${git.replaceAll("'", `'\\''`)}' "$@"\n`, {
      mode: 0o700,
      flag: "wx",
    });
    renameSync(pending, join(directory, "git"));
  } catch (error) {
    rmSync(pending, { force: true });
    throw error;
  }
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
    /** Tests replace these three; the bridge uses the defaults. */
    xcodeSelect?: string;
    xcodeSelectTimeoutMs?: number;
    readableApplications?: string;
  } = {},
): CoordinatorGit | undefined {
  if ((options.platform ?? process.platform) !== "darwin") return undefined;
  if (!isCoordinatorReadOnlyEnvironment(env)) return undefined;
  try {
    const selected = options.developerDirectory
      ? options.developerDirectory(env)
      : selectedDeveloperDirectory(env, options.xcodeSelect, options.xcodeSelectTimeoutMs);
    if (!isAbsolute(selected)) return undefined;
    const git = join(selected, "usr", "bin", "git");
    accessSync(git, constants.X_OK);
    const real = realpathSync(git);
    if (!statSync(real).isFile()) return undefined;
    if (real.startsWith(`${options.readableApplications ?? SANDBOX_READABLE_APPLICATIONS}/`)) {
      return { directory: dirname(real), launcher: false };
    }
    const attachmentRoot = env[BRIDGE_ATTACHMENT_ROOT_ENV]?.trim();
    if (!attachmentRoot || !isAbsolute(attachmentRoot)) return undefined;
    assertUnlinkedAttachmentRoot(attachmentRoot, env[COORDINATOR_PROTECTED_DATA_DIR_ENV]?.trim());
    return { directory: writeLauncher(attachmentRoot, real), launcher: true };
  } catch {
    return undefined;
  }
}

import { EDITOR_FILE_MISSING_MESSAGE } from "@orkestrator/protocol/file-write-precondition";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants as fsConstants, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CommandFailedError, runCommand } from "./command-capture.js";
import {
  MAX_TEXT_FILE_BYTES,
  MAX_TEXT_FILE_SIZE_LABEL,
  readReadableHostFile,
  type ReadableHostRoot,
  validateRelativeFilePath,
  writeConfinedFile,
} from "./path-safety.js";

export {
  CommandFailedError,
  commandInvocationCount,
  GitRemoteTimeoutError,
  observeCommandInvocations,
  nonInteractiveGitEnv,
  runCommand,
  runCommandBuffer,
  type ExecBufferResult,
  type ExecResult,
} from "./command-capture.js";

export function spawnCommand(
  command: string,
  args: string[] = [],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; detached?: boolean } = {},
): ChildProcessWithoutNullStreams {
  return spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    detached: options.detached,
    stdio: "pipe",
  });
}

/**
 * Shell functions of `PARENT_BOUND_SCRIPT`. They hold no single quote, because
 * the script embeds them in one.
 *
 * `born` prints when a process started, and `end` stops the command `c` only
 * while that still equals `i`, the start time noted when the command was
 * started. `end` keeps signalling for seconds, and a PID is free for any new
 * process as soon as the command has been reaped, so the number alone could
 * come to name an unrelated process. Linux gives the start time in `/proc`
 * (field 22, counted here after the parenthesised name); elsewhere `ps` does,
 * in a fixed time zone so that a change of zone does not look like another
 * process. Where neither works both are empty, and the command is still stopped.
 */
export const PARENT_BOUND_FUNCTIONS = [
  "born() {",
  'if [ -r "/proc/$1/stat" ]; then',
  'read -r l <"/proc/$1/stat" && set -- ${l##*) } && echo "${20}"',
  'else TZ=UTC LC_ALL=C ps -o lstart= -p "$1"',
  "fi 2>/dev/null",
  "}",
  "end() {",
  "n=0",
  'while [ "$n" -lt 25 ] && kill -0 "$c" 2>/dev/null; do',
  'b=$(born "$c")',
  'if [ "$b" = "$i" ]; then',
  'if [ "$n" -lt 20 ]; then kill "$c"; else kill -KILL "$c"; fi 2>/dev/null',
  'elif [ -n "$b" ]; then return',
  "fi",
  "n=$((n+1))",
  "sleep 0.1",
  "done",
  "}",
].join("\n");

/**
 * Starts the stdin watcher, then becomes the command. Runs as its own shell, so
 * `$$` is the PID the command will have.
 *
 * The watcher ignores the signals that stop a follower: it has to outlast the
 * wrapper. It ends once the backend closes the pipe, which it also does when it
 * sees the wrapper exit. It holds neither of the command's output pipes, so it
 * never delays the wrapper's `close`.
 *
 * A path that does not exist ends here with 127, the status a shell gives a
 * missing command: `exec` in macOS's `/bin/sh` (Bash 3.2) reports 126 for it.
 */
const PARENT_BOUND_LAUNCHER = [
  PARENT_BOUND_FUNCTIONS,
  'case $1 in */*) [ -e "$1" ] || { echo "$1: not found" >&2; exit 127; } ;; esac',
  "c=$$",
  'i=$(born "$c")',
  '( trap "" HUP INT TERM; while read -r _; do :; done; end ) <&3 >/dev/null 2>&1 &',
  'exec "$@" 3<&-',
].join("\n");

/**
 * Runs `"$@"` until it exits, this backend closes the wrapper's stdin, or the
 * wrapper is signalled. The backend never writes to that pipe, so EOF means the
 * backend is gone: a SIGKILL skips every shutdown path, and a follower that
 * only ever reads (`docker events`) would otherwise run forever as an orphan.
 *
 * An asynchronous list's stdin is /dev/null in a non-interactive shell, so the
 * pipe is kept on fd 3 for the watcher.
 *
 * The command never runs without its watcher: the process that becomes the
 * command starts it first. A wrapper killed with SIGKILL, at any moment, leaves
 * either no command or one whose watcher sees the backend close the pipe.
 *
 * The trap is installed before the command starts. The command can run, and
 * print, before this shell reaches its next line, so a signal sent as soon as
 * the command is seen used to kill the wrapper by default and orphan the
 * command (flake case 4471). A signal that arrives before `c` is known is
 * remembered and delivered once it is; `i` is set first, because `end` signals
 * nothing without it.
 *
 * One signal is not enough to end the command, and the wrapper never exits on
 * the strength of having sent one. A freshly forked command still carries this
 * shell's trap until it executes its own program, so a SIGTERM that arrives in
 * between succeeds and is lost with the trap. The wrapper used to send one,
 * exit, and leave the command running for good: a follower stopped within
 * milliseconds of starting on a busy macOS host (seen as
 * `docker events` left behind by backend test runs, flake case 4471). `end`
 * repeats the signal until the command is gone and turns to SIGKILL after about
 * two seconds, so a command that ignores SIGTERM ends too.
 */
export const PARENT_BOUND_SCRIPT = [
  PARENT_BOUND_FUNCTIONS,
  "c=",
  "stop=",
  "trap 'stop=1; [ -z \"$c\" ] || end' HUP INT TERM",
  "exec 3<&0",
  `/bin/sh -c '${PARENT_BOUND_LAUNCHER}' "$0" "$@" </dev/null &`,
  'i=$(born "$!")',
  "c=$!",
  '[ -z "$stop" ] || end',
  "exec 3<&-",
  'wait "$c"',
  'exit "$?"',
].join("\n");

/**
 * A long-running follower that cannot outlive the backend (POSIX hosts). Its
 * stdout and stderr are the command's; `kill()` stops the command too.
 */
export function spawnParentBoundCommand(
  command: string,
  args: string[] = [],
): ChildProcessWithoutNullStreams {
  if (process.platform === "win32") return spawnCommand(command, args);
  return spawnCommand("/bin/sh", [
    "-c",
    PARENT_BOUND_SCRIPT,
    "orkestrator-follower",
    command,
    ...args,
  ]);
}

/** `stalled`: a directory on PATH did not answer in time, and no other has it. */
export type CommandLookup = "found" | "missing" | "stalled";

/** How long a lookup waits for PATH's directories, a hung network mount included. */
const COMMAND_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * File checks that have not answered yet. A check on a hung mount cannot be
 * cancelled and holds a thread until the mount answers, so later lookups wait
 * for that one instead of starting another.
 */
const pendingFileChecks = new Map<string, Promise<boolean>>();

function sharedFileCheck(key: string, check: () => Promise<boolean>): Promise<boolean> {
  const pending = pendingFileChecks.get(key);
  if (pending) return pending;
  const started = check()
    .catch(() => false)
    .finally(() => pendingFileChecks.delete(key));
  pendingFileChecks.set(key, started);
  return started;
}

async function directoryHasCommand(directory: string, command: string): Promise<boolean> {
  // The directory first: on a hung mount every command then shares one check.
  const readable = await sharedFileCheck(`directory:${directory}`, async () =>
    (await fs.stat(directory)).isDirectory(),
  );
  if (!readable) return false;
  const candidate = path.join(directory, command);
  return sharedFileCheck(`file:${candidate}`, async () => {
    // A directory passes the access check too, and cannot be run.
    if (!(await fs.stat(candidate)).isFile()) return false;
    await fs.access(candidate, fsConstants.X_OK);
    return true;
  });
}

/**
 * Whether `command` is an executable file in one of `PATH`'s directories now.
 *
 * Looked up in this process rather than by running `which`: that reports a
 * host where nothing can be started (no temporary directory for the capture, a
 * spawn that fails, a lookup that times out under load, no `which` at all) as
 * a missing program, and its caller then tells the user to install something
 * they have.
 *
 * The directories are read side by side, so one that hangs does not hide a
 * program in a later one.
 */
export async function lookUpCommand(
  command: string,
  {
    timeoutMs = COMMAND_LOOKUP_TIMEOUT_MS,
    searchPath = process.env.PATH ?? "",
  }: {
    timeoutMs?: number;
    /** In place of `PATH`, and in its form. Not used on Windows. */
    searchPath?: string;
  } = {},
): Promise<CommandLookup> {
  if (process.platform === "win32") {
    try {
      await runCommand("where", [command], { timeoutMs });
      return "found";
    } catch (error) {
      return error instanceof CommandFailedError && error.timedOut ? "stalled" : "missing";
    }
  }
  const directories = new Set(searchPath.split(path.delimiter).filter(Boolean));
  const { promise, resolve } = Promise.withResolvers<CommandLookup>();
  const deadline = setTimeout(() => resolve("stalled"), timeoutMs);
  void Promise.all(
    Array.from(directories, async (directory) => {
      if (await directoryHasCommand(directory, command)) resolve("found");
    }),
  ).then(() => resolve("missing"));
  try {
    return await promise;
  } finally {
    clearTimeout(deadline);
  }
}

/** `lookUpCommand` for a caller that only asks whether it can use the command. */
export async function commandExists(command: string): Promise<boolean> {
  return (await lookUpCommand(command)) === "found";
}

export function homePath(...segments: string[]): string {
  return path.join(os.homedir(), ...segments);
}

export async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function readFileBase64(
  filePath: string,
  allowedRoots?: readonly ReadableHostRoot[],
): Promise<string> {
  return (await readReadableHostFile(filePath, allowedRoots)).toString("base64");
}

/**
 * Writes a base64 payload into a worktree, overwriting an existing file.
 *
 * A plain `mkdir -p` + `writeFile` follows a symlink planted anywhere along the
 * path, so this goes through the confined writer that creates and validates
 * every ancestor itself. The returned path stays the lexical join of the caller's
 * root: callers echo it back to the renderer, which knows the worktree by the
 * path it asked for, not by its canonical form.
 */
/**
 * Replace (or create) one worktree file: the payload is written in full to a
 * temporary sibling and renamed over the target, so a reader never sees a
 * partial file. Replacing a file keeps its permission bits. `expectedSha256`
 * publishes only while the target still has those bytes (see
 * `writeConfinedFile`).
 */
export async function writeFileBase64(
  rootPath: string,
  relativePath: string,
  base64Data: string,
  options: { expectedSha256?: string; expectedAbsent?: boolean } = {},
): Promise<string> {
  const safeRelativePath = validateRelativeFilePath(relativePath, "relative file path");
  await writeConfinedFile(rootPath, safeRelativePath, base64Data, {
    exclusive: options.expectedAbsent === true,
    createAncestors: !options.expectedSha256 && !options.expectedAbsent,
    expectedAbsent: options.expectedAbsent,
    label: "relative file path",
    preserveExistingMode: true,
    ...(options.expectedSha256 ? { expectedSha256: options.expectedSha256 } : {}),
  });
  return path.join(rootPath, safeRelativePath);
}

export function inferLanguage(filePath: string): string {
  const extension = path.extname(filePath).slice(1).toLowerCase();
  const basename = path.basename(filePath).toLowerCase();
  // `.env`, `.env.local`, `.env.production` and `production.env`. A bare
  // `.env` has no extension as far as `extname` is concerned.
  if (basename === ".env" || basename.startsWith(".env.") || extension === "env") {
    return "dotenv";
  }
  const aliases: Record<string, string> = {
    js: "javascript",
    jsx: "javascript",
    ts: "typescript",
    tsx: "typescript",
    rs: "rust",
    py: "python",
    rb: "ruby",
    sh: "shell",
    zsh: "shell",
    bash: "shell",
    md: "markdown",
    yml: "yaml",
    yaml: "yaml",
  };
  return aliases[extension] ?? extension;
}

export function decodeEditorTextFile(contents: Uint8Array): string {
  if (contents.byteLength > MAX_TEXT_FILE_BYTES) {
    throw new Error(
      `File is too large to open in the editor (maximum size is ${MAX_TEXT_FILE_SIZE_LABEL})`,
    );
  }
  if (contents.includes(0)) {
    throw new Error("Binary files cannot be opened in the text editor");
  }
  try {
    // Treat a UTF-8 BOM as text rather than decoder metadata so opening and
    // saving an unchanged editor buffer preserves the original bytes.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(contents);
  } catch {
    throw new Error("File is not valid UTF-8 text and cannot be opened in the editor");
  }
}

export function assertEditorTextFileSize(size: number): void {
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error("File size could not be determined safely");
  }
  if (size > MAX_TEXT_FILE_BYTES) {
    throw new Error(
      `File is too large to open in the editor (maximum size is ${MAX_TEXT_FILE_SIZE_LABEL})`,
    );
  }
}

function isPathInsideRoot(filePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, filePath);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

export async function readTextFile(
  rootPath: string,
  relativePath: string,
  testHooks: { afterInitialValidation?: () => void | Promise<void> } = {},
): Promise<{ path: string; content: string; language: string }> {
  const safeRelativePath = validateRelativeFilePath(relativePath, "relative file path");

  const fullPath = path.join(rootPath, safeRelativePath);
  const [canonicalRoot, canonicalTarget] = await Promise.all([
    fs.realpath(rootPath),
    fs.realpath(fullPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") throw new Error(EDITOR_FILE_MISSING_MESSAGE);
      throw error;
    }),
  ]);
  if (!isPathInsideRoot(canonicalTarget, canonicalRoot)) {
    throw new Error("File is outside the local worktree");
  }
  const handle = await fs.open(
    canonicalTarget,
    fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
  );
  let contents: Buffer;
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new Error("File is not a regular file");
    assertEditorTextFileSize(stats.size);
    await testHooks.afterInitialValidation?.();

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes <= MAX_TEXT_FILE_BYTES) {
      const remaining = MAX_TEXT_FILE_BYTES + 1 - totalBytes;
      const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    contents = Buffer.concat(chunks, totalBytes);

    const [finalStats, finalTarget] = await Promise.all([handle.stat(), fs.realpath(fullPath)]);
    if (
      !finalStats.isFile() ||
      finalStats.dev !== stats.dev ||
      finalStats.ino !== stats.ino ||
      finalTarget !== canonicalTarget ||
      !isPathInsideRoot(finalTarget, canonicalRoot)
    ) {
      throw new Error("File changed while it was being read; please try again");
    }
  } finally {
    await handle.close();
  }
  return {
    path: safeRelativePath,
    content: decodeEditorTextFile(contents),
    language: inferLanguage(safeRelativePath),
  };
}

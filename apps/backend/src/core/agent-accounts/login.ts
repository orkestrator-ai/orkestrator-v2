import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import path from "node:path";

import type { AgentAccountPlatform } from "@orkestrator/protocol/agent-accounts";

/**
 * Drives a provider CLI's own login against one account directory.
 *
 * - Claude: `claude auth login` prints an authorize URL and reads the code the
 *   browser shows from stdin.
 * - Codex: `codex login --device-auth` prints a verification URL and a one-time
 *   code, then exits once the user approves it. Device code avoids the browser
 *   flow's fixed `127.0.0.1:1455` callback.
 * - GitHub: `gh auth login --web` behaves like Codex's device flow (see
 *   `git/github-cli-setup.ts`).
 *
 * The CLI owns the OAuth exchange and writes the credential where it always
 * does for that directory; this module never sees a token.
 */

const MAX_OUTPUT_BYTES = 64 * 1024;
const LOGIN_STARTUP_TIMEOUT_MS = 30_000;
/** Codex's device code expires after 15 minutes; Claude's flow is given the same. */
const LOGIN_TOTAL_TIMEOUT_MS = 16 * 60_000;
const MAX_LOGIN_CODE_LENGTH = 512;

// Matching the ESC control character is the point: it opens every ANSI sequence.
// oxlint-disable-next-line no-control-regex
const ANSI_PATTERN = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const URL_PATTERN = /https:\/\/[^\s"'<>]+/g;
const DEVICE_CODE_PATTERN = /\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export interface ParsedLoginPrompt {
  url?: string;
  userCode?: string;
}

/** Claude prints the authorize URL once, after "visit:". */
export function parseClaudeLoginOutput(output: string): ParsedLoginPrompt {
  const text = stripAnsi(output);
  const url = (text.match(URL_PATTERN) ?? []).find((candidate) =>
    /\/oauth\/authorize\b/.test(candidate),
  );
  return url ? { url } : {};
}

/** Codex prints a verification URL and a code such as `ABCD-EFGH1`. */
export function parseCodexDeviceLoginOutput(output: string): ParsedLoginPrompt {
  const text = stripAnsi(output);
  const url = (text.match(URL_PATTERN) ?? []).find((candidate) =>
    /auth\.openai\.com\/.*device/.test(candidate),
  );
  const userCode = text.match(DEVICE_CODE_PATTERN)?.[0];
  return { ...(url ? { url } : {}), ...(userCode ? { userCode } : {}) };
}

/** gh prints `One-time code (ABCD-1234)` and `https://github.com/login/device`. */
export function parseGitHubDeviceLoginOutput(output: string): ParsedLoginPrompt {
  const text = stripAnsi(output);
  const url = (text.match(URL_PATTERN) ?? []).find((candidate) =>
    /^https:\/\/github\.com\/login\/device\b/.test(candidate),
  );
  const userCode = text.match(DEVICE_CODE_PATTERN)?.[0];
  return { ...(url ? { url } : {}), ...(userCode ? { userCode } : {}) };
}

const FAILURE_LINE_PATTERN =
  /\b(error|fail(?:ed|ure)?|couldn'?t|could not|cannot|can't|unable|denied|invalid|locked|not allowed|expired|refused|forbidden)\b/i;
/** Anything long enough to be a token, a state value or a key. */
const SECRET_SHAPE_PATTERN = /[A-Za-z0-9_\-.~+/=]{24,}/g;
const MAX_FAILURE_REASON_LENGTH = 200;

/**
 * Why a login CLI exited unsuccessfully, from its own output, or undefined
 * when it printed nothing recognisable.
 *
 * Only the requesting client sees this; it is never logged. It is still
 * scrubbed, because the output also holds the authorize URL (PKCE challenge
 * and state) and the device code: lines with a URL or a code are skipped
 * outright, and anything shaped like a token is cut from the line chosen.
 */
export function loginFailureReason(output: string): string | undefined {
  const lines = stripAnsi(output)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line &&
        !/https?:\/\//i.test(line) &&
        !DEVICE_CODE_PATTERN.test(line) &&
        FAILURE_LINE_PATTERN.test(line),
    );
  const line = lines.at(-1);
  if (!line) return undefined;
  const scrubbed = line.replace(SECRET_SHAPE_PATTERN, "…").replace(/\s+/g, " ").trim();
  return scrubbed.length > MAX_FAILURE_REASON_LENGTH
    ? `${scrubbed.slice(0, MAX_FAILURE_REASON_LENGTH - 1)}…`
    : scrubbed;
}

/** The message for a login CLI that exited with `code`, naming what to do where it can. */
export function loginFailureMessage(code: number | null, output: string): string {
  const reason = loginFailureReason(output);
  if (!reason) return `The sign-in did not complete (exit code ${code ?? "unknown"})`;
  const hint = /keychain/i.test(reason)
    ? " Unlock this machine's login keychain (sign in at its desktop), then try again."
    : /\b(invalid|state)\b.*\bcode\b|\bcode\b.*\b(invalid|expired)\b/i.test(reason)
      ? " Start the sign-in again and paste the code from the newest browser page."
      : "";
  return `The sign-in did not complete: ${reason}${hint}`;
}

/** Which CLI a login drives: an agent account, or the host's GitHub CLI. */
export type LoginFlowKind = AgentAccountPlatform | "github";

export interface AgentAccountLoginCommand {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

/**
 * What a login CLI is told to run as its browser: a no-op in the shim
 * directory. A bare name, found through PATH, because several CLIs split
 * `BROWSER` on spaces and the data directory's path contains one on macOS.
 */
const NO_BROWSER_COMMAND = "orkestrator-no-browser";

/**
 * A directory holding no-op `open`/`xdg-open` so the CLI does not open a
 * browser on the backend's desktop. The renderer opens the URL itself, which
 * also works when it is a browser client on another machine.
 */
export async function ensureBrowserShim(directory: string): Promise<string> {
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  for (const name of ["open", "xdg-open", "x-www-browser", "www-browser", NO_BROWSER_COMMAND]) {
    const file = path.join(directory, name);
    await fs.writeFile(file, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    await fs.chmod(file, 0o700);
  }
  return directory;
}

/** `env` with every command a login CLI opens a page with replaced by the shim. */
export function envWithoutBrowser(
  env: NodeJS.ProcessEnv,
  browserShimDirectory: string,
): NodeJS.ProcessEnv {
  return {
    ...env,
    PATH: [browserShimDirectory, env.PATH].filter(Boolean).join(path.delimiter),
    BROWSER: NO_BROWSER_COMMAND,
    GH_BROWSER: NO_BROWSER_COMMAND,
  };
}

const MACOS_SANDBOX_EXEC = "/usr/bin/sandbox-exec";
/** Everything is allowed except asking macOS to open a page or an app. */
const MACOS_NO_OPEN_PROFILE = "(version 1)(allow default)(deny lsopen)";

/** What decides how a login CLI is kept from opening a page on this machine. */
export interface LoginHost {
  platform: NodeJS.Platform;
  exists: (file: string) => boolean;
}

export const THIS_LOGIN_HOST: LoginHost = { platform: process.platform, exists: existsSync };

/** Whether `withoutSystemBrowserLaunch` can keep its promise on this machine. */
export function canPreventSystemBrowserLaunch(host: LoginHost = THIS_LOGIN_HOST): boolean {
  return host.platform !== "darwin" || host.exists(MACOS_SANDBOX_EXEC);
}

/**
 * The command for a CLI that asks macOS itself to open the page, so no
 * `open` on PATH and no `BROWSER` can stop it. Grok's `login --device-auth`
 * does this; it still prints the address and the code. The wrapper replaces
 * itself with the CLI, so signals reach the CLI directly. Not for a CLI whose
 * login lives in the Keychain, which this has not been checked with.
 *
 * Throws on a Mac without the wrapper: running the CLI bare would open the
 * page on this machine, which is what the caller asked to prevent.
 */
export function withoutSystemBrowserLaunch(
  command: { executable: string; args: string[] },
  host: LoginHost = THIS_LOGIN_HOST,
): { executable: string; args: string[] } {
  if (host.platform !== "darwin") return command;
  if (!canPreventSystemBrowserLaunch(host))
    throw new Error("This Mac cannot stop the sign-in from opening a page.");
  return {
    executable: MACOS_SANDBOX_EXEC,
    args: ["-p", MACOS_NO_OPEN_PROFILE, command.executable, ...command.args],
  };
}

/** Credentials inherited from the backend would pre-empt the login being created. */
export const INHERITED_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
] as const;

export function agentAccountLoginCommand(options: {
  platform: AgentAccountPlatform;
  executable: string;
  /**
   * The account directory to sign in to. Absent for Claude's host login, which
   * the CLI writes wherever it always does (Keychain or `~/.claude`).
   */
  accountHome?: string;
  browserShimDirectory: string;
  env?: NodeJS.ProcessEnv;
}): AgentAccountLoginCommand {
  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env), NO_COLOR: "1" };
  for (const key of INHERITED_CREDENTIAL_ENV) delete env[key];
  if (options.platform === "claude") {
    if (options.accountHome) env.CLAUDE_CONFIG_DIR = options.accountHome;
    return {
      command: options.executable,
      args: ["auth", "login"],
      env: envWithoutBrowser(env, options.browserShimDirectory),
    };
  }
  if (options.accountHome) env.CODEX_HOME = options.accountHome;
  return { command: options.executable, args: ["login", "--device-auth"], env };
}

export interface AgentAccountLoginHandle {
  url: string;
  userCode?: string;
  needsCode: boolean;
  /** Settles when the CLI exits: resolves on a clean exit, rejects otherwise. */
  completion: Promise<void>;
  submitCode: (code: string) => void;
  cancel: () => void;
}

export type SpawnLike = (
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; stdio: ["pipe", "pipe", "pipe"] },
) => ChildProcess;

/**
 * Spawn the login and resolve once it has printed what the user needs.
 *
 * Output is bounded and never logged: it carries the authorize URL's PKCE
 * challenge and state, and whatever the CLI prints about the account.
 */
export async function beginAgentAccountLogin(
  platform: LoginFlowKind,
  command: AgentAccountLoginCommand,
  options: {
    spawnImpl?: SpawnLike;
    startupTimeoutMs?: number;
    totalTimeoutMs?: number;
    /**
     * Cancels a login that has not shown its prompt yet, when there is no
     * handle to cancel. Ignored once the handle is returned.
     */
    signal?: AbortSignal;
  } = {},
): Promise<AgentAccountLoginHandle> {
  if (options.signal?.aborted) throw new Error("The sign-in was cancelled");
  const spawnImpl: SpawnLike = options.spawnImpl ?? spawn;
  const child = spawnImpl(command.command, command.args, {
    env: command.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let settleCompletion: (error?: Error) => void = () => undefined;
  const completion = new Promise<void>((resolve, reject) => {
    let settled = false;
    settleCompletion = (error) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };
  });
  // The caller may never observe completion when startup fails first.
  void completion.catch(() => undefined);

  let resolvePrompt: (value: ParsedLoginPrompt) => void = () => undefined;
  let rejectPrompt: (error: Error) => void = () => undefined;
  const prompt = new Promise<ParsedLoginPrompt>((resolve, reject) => {
    resolvePrompt = resolve;
    rejectPrompt = reject;
  });
  void prompt.catch(() => undefined);

  // The CLIs trap SIGTERM (Codex even exits 0), so an exit we caused must
  // never read as a completed sign-in.
  let cancelled = false;
  const cancel = (): void => {
    cancelled = true;
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  };
  const startupTimer = setTimeout(() => {
    // Settle before killing: the exit that follows would otherwise report a
    // timeout as a cancellation.
    const error = new Error("The sign-in did not start in time");
    rejectPrompt(error);
    settleCompletion(error);
    cancel();
  }, options.startupTimeoutMs ?? LOGIN_STARTUP_TIMEOUT_MS);
  startupTimer.unref?.();
  const totalTimer = setTimeout(() => {
    settleCompletion(new Error("The sign-in timed out"));
    cancel();
  }, options.totalTimeoutMs ?? LOGIN_TOTAL_TIMEOUT_MS);
  totalTimer.unref?.();

  let output = "";
  const parse =
    platform === "claude"
      ? parseClaudeLoginOutput
      : platform === "github"
        ? parseGitHubDeviceLoginOutput
        : parseCodexDeviceLoginOutput;
  const onData = (chunk: Buffer | string): void => {
    output += chunk.toString();
    if (output.length > MAX_OUTPUT_BYTES) output = output.slice(-MAX_OUTPUT_BYTES);
    const parsed = parse(output);
    if (parsed.url && (platform === "claude" || parsed.userCode)) {
      clearTimeout(startupTimer);
      resolvePrompt(parsed);
    }
  };
  child.stdout?.on("data", onData);
  child.stderr?.on("data", onData);
  child.stdin?.on("error", () => undefined);

  child.once("error", (error) => {
    clearTimeout(startupTimer);
    clearTimeout(totalTimer);
    rejectPrompt(error);
    settleCompletion(error);
  });
  child.once("exit", (code, signal) => {
    clearTimeout(startupTimer);
    clearTimeout(totalTimer);
    const error = new Error(
      cancelled || signal ? "The sign-in was cancelled" : loginFailureMessage(code, output),
    );
    rejectPrompt(error);
    settleCompletion(code === 0 && !cancelled ? undefined : error);
  });

  options.signal?.addEventListener("abort", cancel, { once: true });
  const parsed = await prompt.finally(() => options.signal?.removeEventListener("abort", cancel));
  return {
    url: parsed.url!,
    ...(parsed.userCode ? { userCode: parsed.userCode } : {}),
    needsCode: platform === "claude",
    completion,
    submitCode: (code: string) => {
      const trimmed = code.trim();
      if (!trimmed || trimmed.length > MAX_LOGIN_CODE_LENGTH || /[\r\n]/.test(trimmed)) {
        throw new Error("The sign-in code is not valid");
      }
      if (!child.stdin || child.stdin.destroyed) {
        throw new Error("The sign-in is no longer waiting for a code");
      }
      child.stdin.write(`${trimmed}\n`);
    },
    cancel,
  };
}

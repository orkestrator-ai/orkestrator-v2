/**
 * Continuing a conversation on another Claude account.
 *
 * Orkestrator's automatic account switching moves an open conversation to
 * another included account when the first one runs out. From Claude Code
 * 2.1.339 a print or SDK run stops before it continues a conversation that
 * another account or API key began (the owner is the `session-owner` row in
 * the transcript; the stop is rolled out by Anthropic's servers). 2.1.341
 * documents `--allow-account-switch`, which lets the run continue the same
 * session on the current sign-in. The bridge starts a fresh CLI with
 * `resume` for every turn, so every resume carries the flag
 * (`docs/reports/2026-12-11-claude-account-switch-failover.md`, decision D1).
 * The environment variable `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG` is not used:
 * it is not on the CLI's environment-variable reference and would also reach
 * any interactive `claude` that inherits it.
 *
 * An older CLI rejects the unknown option and every resume would fail, so the
 * flag is left off a CLI known to be older than 2.1.341, and off a bare
 * `claude` found on PATH (`resolveClaudeBinary`'s fallback) unless a bounded
 * version probe at launch confirms support. A CLI named by a path is the managed pin or the
 * image's, which move with this bridge, and an unset path is the SDK's own CLI.
 *
 * The CLI still refuses a conversation that has been in an organization that
 * keeps conversations for a limited time, whatever the flag says, and a CLI
 * that dropped the flag would refuse every switched conversation. Both are
 * recognised by their wording and shown as a specific notice instead of a
 * generic error, so a failover that stops working is visible.
 */

import { execFile } from "node:child_process";

/** The CLI option, as an SDK `extraArgs` key (`--allow-account-switch`). */
export const CLAUDE_ALLOW_ACCOUNT_SWITCH_ARG = "allow-account-switch";

/** The first Claude Code release that accepts `--allow-account-switch`. */
export const CLAUDE_ACCOUNT_SWITCH_FLAG_SINCE = [2, 1, 341] as const;

/** Bound on remembered executables; each entry is one path and one version. */
const MAX_OBSERVED_EXECUTABLES = 16;

/** The version each executable reported in a `system/init` or initialize answer. */
const observedVersions = new Map<string, string>();

function executableKey(executable: string | undefined): string {
  return executable?.trim() ?? "";
}

function configuredExecutable(): string | undefined {
  const value = process.env.CLAUDE_CLI_PATH?.trim();
  return value ? value : undefined;
}

/** `true`/`false` for a parsable version, `undefined` otherwise. */
export function claudeVersionAcceptsAccountSwitch(version: unknown): boolean | undefined {
  if (typeof version !== "string") return undefined;
  const parts = version.trim().match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!parts) return undefined;
  for (let index = 0; index < CLAUDE_ACCOUNT_SWITCH_FLAG_SINCE.length; index += 1) {
    const difference = Number(parts[index + 1]) - CLAUDE_ACCOUNT_SWITCH_FLAG_SINCE[index]!;
    if (difference !== 0) return difference > 0;
  }
  return true;
}

/**
 * Remember the version a run of the configured CLI reported. Called from every
 * `system/init` and from the command probe's initialize answer; nothing is
 * sent to learn it.
 */
export function noteClaudeCliVersion(
  version: unknown,
  executable: string | undefined = configuredExecutable(),
): void {
  if (typeof version !== "string" || claudeVersionAcceptsAccountSwitch(version) === undefined) {
    return;
  }
  const key = executableKey(executable);
  observedVersions.delete(key);
  observedVersions.set(key, version.trim().slice(0, 64));
  while (observedVersions.size > MAX_OBSERVED_EXECUTABLES) {
    const oldest = observedVersions.keys().next().value;
    if (oldest === undefined) break;
    observedVersions.delete(oldest);
  }
}

/** Test seam: forget every remembered version. */
export function resetObservedClaudeCliVersions(): void {
  observedVersions.clear();
}

/** Whether the CLI this bridge starts accepts `--allow-account-switch`. */
export function claudeCliAcceptsAccountSwitch(
  executable: string | undefined = configuredExecutable(),
): boolean {
  const observed = observedVersions.get(executableKey(executable));
  const known = claudeVersionAcceptsAccountSwitch(observed);
  if (known !== undefined) return known;
  // The SDK's own CLI, pinned with the SDK in this bridge's package.json.
  if (!executable) return true;
  // A path is a pinned install; a bare name is whatever PATH holds.
  return executable.includes("/") || executable.includes("\\");
}

/**
 * The `extraArgs` a query adds when it resumes a conversation: the switch
 * permission when the CLI accepts it, else nothing.
 */
export async function claudeResumeExtraArgs(
  resuming: boolean,
  cwd: string,
  env: NodeJS.ProcessEnv,
  executable: string | undefined = configuredExecutable(),
): Promise<Record<string, null>> {
  if (!resuming) return {};
  // A bare name can resolve differently across worktrees or after a PATH
  // update. Probe it with the same lookup as the SDK launch.
  const supported =
    executable && !/[\\/]/.test(executable)
      ? await probeClaudeAccountSwitchSupport(executable, cwd, env.PATH)
      : claudeCliAcceptsAccountSwitch(executable);
  return supported ? { [CLAUDE_ALLOW_ACCOUNT_SWITCH_ARG]: null } : {};
}

async function probeClaudeAccountSwitchSupport(
  executable: string,
  cwd: string,
  path: string | undefined,
): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      executable,
      ["--version"],
      {
        cwd,
        env: { PATH: path, SystemRoot: process.env.SystemRoot, DISABLE_AUTOUPDATER: "1" },
        timeout: 2_000,
        killSignal: "SIGKILL",
        maxBuffer: 4096,
        windowsHide: true,
      },
      (error, stdout) => {
        // A failed probe leaves the option off so older CLIs can still resume.
        resolve(!error && claudeVersionAcceptsAccountSwitch(stdout) === true);
      },
    );
  });
}

export type ClaudeAccountSwitchRefusal = "account-owner" | "limited-retention";

/** Bound on the text searched; the refusals are a few hundred characters. */
const MAX_REFUSAL_SEARCH_CHARS = 16_384;

/**
 * Wording of the CLI's refusals, read from the 2.1.341 binary's strings. The
 * limited-retention refusal is checked first: it can also mention the
 * account, and it has no bypass.
 */
const LIMITED_RETENTION_PATTERNS: readonly RegExp[] = [
  /keeps conversations for a limited time/i,
  /continues only on a sign-in to that organization/i,
  /opens only on a sign-in to that organization/i,
];
const ACCOUNT_OWNER_PATTERNS: readonly RegExp[] = [
  /\bthis session belongs to another account\b/i,
  /\bthis session belongs to\b[^\n]{0,200}\b(account|api key|sign-in)\b/i,
  /\bcan(?:'|’|no)?t continue on (?:your current|the current|this) sign-in\b/i,
];

/**
 * Which refusal, if any, a failed turn's text is. Matches only the CLI's own
 * refusal wording, so ordinary errors are left alone.
 */
export function classifyClaudeAccountSwitchRefusal(
  text: string | undefined,
): ClaudeAccountSwitchRefusal | undefined {
  if (!text) return undefined;
  const sample = text.slice(0, MAX_REFUSAL_SEARCH_CHARS);
  // A CLI that does not know the flag names it too; that is not a refusal,
  // and its own error says what is wrong.
  if (/unknown option\W{0,3}--allow-account-switch/i.test(sample)) return undefined;
  if (LIMITED_RETENTION_PATTERNS.some((pattern) => pattern.test(sample))) {
    return "limited-retention";
  }
  if (ACCOUNT_OWNER_PATTERNS.some((pattern) => pattern.test(sample))) return "account-owner";
  return undefined;
}

/** What the user is told instead of the CLI's text, which suggests CLI flags. */
export function claudeAccountSwitchRefusalMessage(kind: ClaudeAccountSwitchRefusal): string {
  switch (kind) {
    case "account-owner":
      return "Claude refused to continue this conversation on the account it is using now, because the conversation began on another Claude account. Orkestrator allows that switch when it resumes a conversation, but this Claude Code did not accept it (it may be older than 2.1.341, or no longer offer the option). Switch back to the account the conversation began on, or start a new conversation to keep using this account.";
    case "limited-retention":
      return "Claude refused to continue this conversation on this account, because it has been in an organization that keeps conversations for a limited time. Such a conversation continues only on a sign-in to that organization: switch back to an account in it, or start a new conversation.";
  }
}

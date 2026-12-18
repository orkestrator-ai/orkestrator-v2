import { createLogger } from "@orkestrator/protocol/logger";
import { classifyCommandFailure } from "@orkestrator/protocol/node/command-failure-reason";
import { CommandFailedError } from "./shell.js";

const log = createLogger("environment");

export interface PendingRenameFailureSummary {
  action?: string;
  reason:
    | "codex-auth-failed"
    | "codex-unavailable"
    | "codex-naming-failed"
    | "command-timed-out"
    | "command-missing"
    | "command-failed"
    | "error";
  error: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
}

/**
 * Codex's stderr without the user's prompt it echoes. A line that appears in
 * the prompt is the echo, not a Codex diagnostic, so a prompt about an
 * "unauthorized page" cannot turn a network failure into a sign-in remedy.
 */
export function withoutEchoedPrompt(text: string, prompt: string | undefined): string {
  if (!prompt) return text;
  return text
    .split(/\r?\n/)
    .filter((line) => {
      const trimmed = line.trim();
      return !trimmed || !prompt.includes(trimmed);
    })
    .join("\n");
}

const CODEX_LOGIN_PATTERN = /auth required|please (?:sign|log) in/i;

/**
 * A rename failure without its message. Codex's stderr repeats the slug
 * prompt, and with it the user's first prompt, so only fields that cannot
 * carry prompt text are kept (AGENTS.md: logs never contain prompts). The
 * text is classified only once the echoed `prompt` is removed, and a
 * structured outcome (timeout, missing executable) always wins over text.
 */
export function summarizePendingRenameFailure(
  error: unknown,
  prompt?: string,
): PendingRenameFailureSummary {
  if (error instanceof Error && error.name === "CodexNamingError") {
    const cause = error.cause;
    const structured =
      cause instanceof CommandFailedError && (cause.timedOut || cause.executableMissing);
    // The classifier reads stderr, or the message when stderr is empty.
    const diagnostics =
      cause instanceof CommandFailedError
        ? withoutEchoedPrompt(
            cause.stderr || (cause.message.startsWith("Command failed") ? "" : cause.message),
            prompt,
          )
        : "";
    const failure = classifyCommandFailure(
      cause instanceof CommandFailedError
        ? {
            stderr: diagnostics,
            message: "",
            exitCode: cause.exitCode,
            signal: cause.signal,
            timedOut: cause.timedOut,
            executableMissing: cause.executableMissing,
          }
        : cause,
    );
    const auth =
      !structured && (failure.reason === "auth-failed" || CODEX_LOGIN_PATTERN.test(diagnostics));
    const unavailable =
      failure.reason === "executable-missing" ||
      failure.reason === "timed-out" ||
      failure.reason === "network-failed";
    return {
      error: error.name,
      reason: auth
        ? "codex-auth-failed"
        : unavailable
          ? "codex-unavailable"
          : "codex-naming-failed",
      action: auth
        ? "Automatic naming needs a Codex login on this machine. Sign in here or name the environment manually."
        : "Codex could not generate a name. Check Codex installation, login and connectivity on this machine or name the environment manually.",
      exitCode: failure.exitCode,
      signal: cause instanceof CommandFailedError ? cause.signal : null,
    };
  }
  if (error instanceof CommandFailedError) {
    return {
      reason: error.timedOut
        ? "command-timed-out"
        : error.executableMissing
          ? "command-missing"
          : "command-failed",
      error: error.name,
      exitCode: error.exitCode,
      signal: error.signal,
    };
  }
  return { reason: "error", error: error instanceof Error ? error.name : typeof error };
}

/** The first retry after a failed first-prompt rename. */
export const PENDING_RENAME_RETRY_BASE_MS = 30_000;
/** The longest wait between retries, so a later sign-in is picked up within it. */
export const PENDING_RENAME_RETRY_MAX_MS = 30 * 60_000;

/**
 * How long to wait after the `failures`-th consecutive failure for one intent:
 * 30 seconds, doubling, capped at 30 minutes. Every failure class backs off
 * the same way. Diagnostic hints never decide whether to retry.
 */
export function pendingRenameRetryDelayMs(failures: number): number {
  const doublings = Math.max(0, Math.floor(failures) - 1);
  return Math.min(PENDING_RENAME_RETRY_BASE_MS * 2 ** doublings, PENDING_RENAME_RETRY_MAX_MS);
}

function isPowerOfTwo(value: number): boolean {
  return (value & (value - 1)) === 0;
}

/**
 * Logs first-prompt naming failures once per environment and intent.
 *
 * A failed rename retries while its intent is pending (see
 * {@link pendingRenameRetryDelayMs}), so a signed-out or offline Codex would
 * otherwise log on every retry. The first failure for an intent is logged in
 * full; later ones only as a count, at the 2nd, 4th, 8th... failure, and once
 * more when a retry succeeds.
 *
 * Not `log.throttled`, which has no such semantics. Its retries back off to 30
 * minutes, so a 60-second window would write a line on every retry where powers
 * of two stay quiet. A changed intent also restarts the count without any
 * success, and the count itself decides the retry delay, so it must exist even
 * while the level is off.
 */
export class PendingRenameFailureLog {
  private readonly failures = new Map<string, { intent: string; count: number }>();

  /** Records a failure and returns how many in a row this intent has had. */
  failed(environmentId: string, intent: string, error: unknown): number {
    const summary = summarizePendingRenameFailure(error, intent);
    const previous = this.failures.get(environmentId);
    if (previous?.intent !== intent) {
      this.failures.set(environmentId, { intent, count: 1 });
      log.warn("rename.failed", { environmentId, ...summary });
      return 1;
    }
    previous.count += 1;
    if (isPowerOfTwo(previous.count)) {
      log.warn("rename.still-failing", {
        environmentId,
        failures: previous.count,
        reason: summary.reason,
        ...(summary.action ? { action: summary.action } : {}),
      });
    }
    return previous.count;
  }

  succeeded(environmentId: string): void {
    const previous = this.failures.get(environmentId);
    if (!previous) return;
    this.failures.delete(environmentId);
    log.warn("rename.recovered", { environmentId, failures: previous.count });
  }

  /** Forget environments that no longer hold a pending rename intent. */
  retainOnly(environmentIds: ReadonlySet<string>): void {
    for (const environmentId of this.failures.keys()) {
      if (!environmentIds.has(environmentId)) this.failures.delete(environmentId);
    }
  }
}

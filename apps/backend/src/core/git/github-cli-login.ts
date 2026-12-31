import { randomUUID } from "node:crypto";

import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import type { AgentAccountLoginHandle } from "../agent-accounts/index.js";

const log = createLogger("git");

export type GitHubCliOperationState = "idle" | "pending" | "succeeded" | "failed";

export interface GitHubCliLoginProgress {
  state: GitHubCliOperationState;
  operationId?: string;
  url?: string;
  userCode?: string;
  error?: string;
}

interface ActiveLogin {
  operationId: string;
  state: Exclude<GitHubCliOperationState, "idle">;
  handle?: AgentAccountLoginHandle;
  /** Reaches a `gh` that has started but not printed its code, so has no handle. */
  starting: AbortController;
  cancelled?: boolean;
  error?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The single in-flight GitHub CLI sign-in of one backend. Owned by
 * `LocalServerRuntime` as `gitHubCliLogin` and driven by `startGitHubCliLogin`,
 * `gitHubCliLoginProgress` and `cancelGitHubCliLogin` in `github-cli-setup.ts`.
 *
 * This isolates progress and cancellation only: `gh auth login` writes the host
 * user's `gh` configuration, so two backends signing in at once still race on it.
 */
export class GitHubCliLoginSlot {
  private active: ActiveLogin | undefined;

  /**
   * Joins the pending sign-in, or begins one with `begin`, which must stop when
   * its signal aborts before it has returned a handle. `onSuccess` runs
   * after a completed sign-in in its own branch: `gh` is signed in whatever
   * it does, so its failure is logged and never reported as a failed sign-in.
   */
  async start(
    begin: (signal: AbortSignal) => Promise<AgentAccountLoginHandle>,
    onSuccess?: () => Promise<void>,
  ): Promise<GitHubCliLoginProgress> {
    if (this.active?.state === "pending") return this.progress();
    const entry: ActiveLogin = {
      operationId: randomUUID(),
      state: "pending",
      starting: new AbortController(),
    };
    this.active = entry;
    let handle: AgentAccountLoginHandle;
    try {
      handle = await begin(entry.starting.signal);
    } catch (error) {
      entry.state = "failed";
      entry.error = entry.cancelled ? "The sign-in was cancelled" : errorMessage(error);
      throw new Error(entry.error);
    }
    if (entry.cancelled) {
      // Cancellation can win while the browser shim is starting. No other
      // observer will subscribe to the staged login’s completion in this case.
      void handle.completion.catch(() => undefined);
      handle.cancel();
      throw new Error("The sign-in was cancelled");
    }
    entry.handle = handle;
    void handle.completion.then(
      () => {
        entry.state = "succeeded";
        if (!onSuccess) return;
        void Promise.resolve()
          .then(onSuccess)
          .catch((error: unknown) => {
            log.warn("github-cli.login-follow-up-failed", {
              error: formatLogError(error, { message: false }),
            });
          });
      },
      (error: unknown) => {
        entry.state = "failed";
        entry.error = entry.cancelled ? "The sign-in was cancelled" : errorMessage(error);
      },
    );
    return this.progress();
  }

  progress(): GitHubCliLoginProgress {
    const entry = this.active;
    if (!entry) return { state: "idle" };
    return {
      state: entry.state,
      operationId: entry.operationId,
      ...(entry.state === "pending" && entry.handle
        ? {
            url: entry.handle.url,
            ...(entry.handle.userCode ? { userCode: entry.handle.userCode } : {}),
          }
        : {}),
      ...(entry.error ? { error: entry.error } : {}),
    };
  }

  /** Cancel a pending sign-in, or dismiss a finished one. */
  cancel(operationId?: string): GitHubCliLoginProgress {
    const entry = this.active;
    if (operationId && entry?.operationId !== operationId) return this.progress();
    this.active = undefined;
    if (entry?.state === "pending") {
      entry.cancelled = true;
      if (entry.handle) entry.handle.cancel();
      else entry.starting.abort();
    }
    return this.progress();
  }
}

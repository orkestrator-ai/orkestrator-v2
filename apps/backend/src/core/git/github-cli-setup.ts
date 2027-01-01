import path from "node:path";
import { portableWorker } from "../portable-worker.js";

import type { CommandContext } from "../commands/index.js";
import { getHostGitHubToken } from "./github-credentials.js";
import {
  beginAgentAccountLogin,
  ensureBrowserShim,
  envWithoutBrowser,
  type SpawnLike,
} from "../agent-accounts/index.js";
import type { GitHubCliLoginProgress } from "./github-cli-login.js";
import { gitHubCli, type GitHubCliSelection } from "./github-cli-binary.js";
import { checkHostTool } from "../host-tools.js";

/**
 * Signs the GitHub CLI in with GitHub's device flow without leaving the app.
 *
 * It drives the same `gh` every GitHub feature runs: the toolchain's pinned
 * copy, which Orkestrator installs with the agent CLIs, or one on PATH. `gh`
 * keeps the login wherever it always does (Keychain or `~/.config/gh`); this
 * module never sees the token.
 */

export const GITHUB_HOSTNAME = "github.com";

/** gh's device code is valid for 15 minutes. */
const LOGIN_TOTAL_TIMEOUT_MS = 16 * 60_000;

export interface GitHubCliStatus {
  installed: boolean;
  /**
   * `gh` holds a login for github.com that github.com did not refuse. An
   * expired or revoked one is false; one that could not be checked (no
   * network) stays true, and `signIn` says so. Always false when `gh` is not
   * installed.
   */
  authenticated: boolean;
  /** What github.com said about the stored login, when there is one. */
  signIn?: {
    state: "working" | "expired" | "not-checked";
    /** When github.com answered; null when it was not checked. */
    checkedAt: string | null;
  };
  /** This runtime may sign `gh` in. False in isolated test profiles. */
  canSignIn: boolean;
  /** The user turned off the startup reminder to set `gh` up. */
  reminderDismissed: boolean;
}

export type { GitHubCliLoginProgress, GitHubCliOperationState } from "./github-cli-login.js";

/**
 * An agent-test profile isolates the host's GitHub configuration, and writing
 * a host login would break that isolation. A portable worker gets GitHub
 * access only from a command node that trusts its host (Settings → Machines),
 * so a workspace caller cannot give it a persistent login of its own or
 * replace the one that command node manages and revokes.
 */
function assertSignInAllowed(context: CommandContext): void {
  if (context.runtimeFlavor === "agent-test") {
    throw new Error("GitHub sign-in is not available in an isolated test profile.");
  }
  if (portableWorker()) {
    throw new Error(
      "A portable worker gets GitHub access from its command node. Open Settings → Machines there and trust this host.",
    );
  }
}

/** An isolated test profile never asks github.com anything. */
async function checkedSignIn(
  context: CommandContext,
  token: string,
): Promise<NonNullable<GitHubCliStatus["signIn"]>> {
  if (context.runtimeFlavor === "agent-test") return { state: "not-checked", checkedAt: null };
  const { state, checkedAt } = await context.runtime.gitHubSignIn.check(
    token,
    context.runtime.gitHubCli,
  );
  return {
    state: state === "accepted" ? "working" : state === "rejected" ? "expired" : "not-checked",
    checkedAt,
  };
}

export async function getGitHubCliStatus(context: CommandContext): Promise<GitHubCliStatus> {
  const installed = await checkHostTool(context, "gh");
  const selection = context.runtime.gitHubCli;
  const [signIn, config] = await Promise.all([
    installed
      ? getHostGitHubToken(selection).then((token) =>
          token ? checkedSignIn(context, token) : undefined,
        )
      : undefined,
    context.storage.loadConfig(),
  ]);
  return {
    installed,
    authenticated: signIn !== undefined && signIn.state !== "expired",
    ...(signIn ? { signIn } : {}),
    canSignIn: installed && context.runtimeFlavor !== "agent-test" && !portableWorker(),
    reminderDismissed: config.global.githubCliReminderDismissed === true,
  };
}

// ---------------------------------------------------------------------------
// Sign-in

export function gitHubCliLoginProgress(context: CommandContext): GitHubCliLoginProgress {
  return context.runtime.localServers.gitHubCliLogin.progress();
}

/**
 * `gh auth login --web` without a terminal prints the one-time code and the
 * device URL, then exits once the user approves it. `GH_TOKEN` and
 * `GITHUB_TOKEN` would make gh refuse to store a login, and a token the backend
 * inherited is not the login the user is creating.
 */
export function gitHubCliLoginCommand(
  selection: GitHubCliSelection | undefined,
  browserShimDirectory: string,
  env = process.env,
) {
  const loginEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1", GH_PROMPT_DISABLED: "1" };
  delete loginEnv.GH_TOKEN;
  delete loginEnv.GITHUB_TOKEN;
  return {
    command: gitHubCli(selection),
    args: ["auth", "login", "--web", "--hostname", GITHUB_HOSTNAME],
    env: envWithoutBrowser(loginEnv, browserShimDirectory),
  };
}

export async function startGitHubCliLogin(
  context: CommandContext,
  options: { spawnImpl?: SpawnLike; shimDirectory?: string } = {},
): Promise<GitHubCliLoginProgress> {
  assertSignInAllowed(context);
  return context.runtime.localServers.gitHubCliLogin.start(
    async (signal) => {
      const shim = await ensureBrowserShim(
        options.shimDirectory ??
          path.join(context.storage.agentAccounts.agentAccountsDirectory(), ".login-shim"),
      );
      return beginAgentAccountLogin(
        "github",
        gitHubCliLoginCommand(context.runtime.gitHubCli, shim),
        {
          spawnImpl: options.spawnImpl,
          totalTimeoutMs: LOGIN_TOTAL_TIMEOUT_MS,
          signal,
        },
      );
    },
    () =>
      context.runtime.prMonitor.viewerPermissions.rotateScope("local-gh", () =>
        context.storage.githubHostLoginCompleted(),
      ),
  );
}

/** Cancel a pending sign-in, or dismiss a finished one. */
export function cancelGitHubCliLogin(
  context: CommandContext,
  operationId?: string,
): GitHubCliLoginProgress {
  return context.runtime.localServers.gitHubCliLogin.cancel(operationId);
}

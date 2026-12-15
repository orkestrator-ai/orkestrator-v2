import { parseGitHubRepositoryRemote } from "@orkestrator/protocol/github-repository";
import { gitHubCli, type GitHubCliSelection } from "./github-cli-binary.js";
import type { runCommand } from "../shell.js";
import {
  getHostGitHubToken,
  HOST_GITHUB_TOKEN_ARGS,
  gitHubCredentialSource,
  gitHubCliEnv,
  type GitHubCliConfigSource,
} from "./github-credentials.js";

// Git appends get/store/erase as $1. Never store the token, and check the
// credential request too: URL-scoped configuration alone is not a secret boundary.
function tokenHelper(lookup = ""): string {
  return `!f() {
  test "$1" = get || return 0
  protocol= host=
  while IFS= read -r line && test -n "$line"; do
    case "$line" in protocol=*) protocol=\${line#protocol=} ;; host=*) host=\${line#host=} ;; esac
  done
  if test "$protocol" = https && test "$host" = github.com; then
    ${lookup}
    printf '%s\n' 'username=x-access-token' "password=$ORKESTRATOR_GITHUB_TOKEN"
  fi
}; f`;
}

/**
 * Git options that answer `https://github.com` with the token in
 * `ORKESTRATOR_GITHUB_TOKEN`, which the caller puts in the transfer's
 * environment. Every other helper is cleared, so nothing else is asked.
 */
export function gitHubTokenCredentialOptions(): string[] {
  return [
    "-c",
    "credential.helper=",
    "-c",
    `credential.https://github.com.helper=${tokenHelper()}`,
  ];
}

/** Per-transfer GitHub authentication; no secrets in argv, URLs or persisted Git config. */
export async function gitHubGitCredentials(
  source: GitHubCliConfigSource | undefined,
  remote: string,
  selection?: GitHubCliSelection,
  run?: typeof runCommand,
): Promise<{ env?: NodeJS.ProcessEnv; gitOptions: string[]; missingGitHubLogin?: boolean }> {
  const parsed = parseGitHubRepositoryRemote(remote);
  if (!parsed.ok) return { gitOptions: [] };
  const env = await gitHubCliEnv(source);
  // Host gh reads its own login. Git needs the token explicitly on machines
  // where gh has never been configured as a Git credential helper.
  const token = env.GH_TOKEN ?? (await getHostGitHubToken(selection, run));
  // Keep public clones and existing SSH keys / Git helpers usable when signed out.
  if (!token) return { gitOptions: [], missingGitHubLogin: true };
  delete env.GH_TOKEN;
  const https = `https://github.com/${parsed.repository.owner}/${parsed.repository.name}.git`;
  return {
    env: { ...env, ORKESTRATOR_GITHUB_TOKEN: token },
    gitOptions: [
      ...gitHubTokenCredentialOptions(),
      // An exact rewrite overrides broader host SSH preferences for this transfer.
      "-c",
      `url.${https}.insteadOf=${remote}`,
      "-c",
      `url.${https}.pushInsteadOf=${remote}`,
    ],
  };
}

export interface GitHubTransferContext {
  storage: GitHubCliConfigSource;
  gitHubCli?: GitHubCliSelection;
}

// An existing checkout may fetch several remotes at once and run repository
// hooks. Resolve the login only inside Git's github.com credential request,
// keeping the token out of the parent Git environment and all other helpers.
export async function hostGitHubCredentialOptions(
  context: GitHubTransferContext,
): Promise<string[]> {
  const { global } = await context.storage.loadConfig();
  if (gitHubCredentialSource(global) !== "host-cli") return [];
  const executable = gitHubCli(context.gitHubCli).replaceAll("'", "'\\''");
  const helper = tokenHelper(`unset GH_TOKEN GITHUB_TOKEN
    ORKESTRATOR_GITHUB_TOKEN=$('${executable}' ${HOST_GITHUB_TOKEN_ARGS.join(" ")} 2>/dev/null) || return 0
    test -n "$ORKESTRATOR_GITHUB_TOKEN" || return 0`);
  return [
    "-c",
    "credential.https://github.com.helper=",
    "-c",
    `credential.https://github.com.helper=${helper}`,
  ];
}

import { isSafeReviewTargetBranch } from "@orkestrator/protocol/review-workflow";
import type { GraphEnvironmentShell } from "./graph/index.js";
import type { Environment } from "./models.js";

// Run merge-tree in a temporary bare gitdir. Only the source object database
// is shared, so attributes in the commits still apply, but checkout-local
// merge drivers and config cannot influence the result.
const HOST_MERGE_SCRIPT = [
  "objects=$(git rev-parse --path-format=absolute --git-path objects) || exit 2",
  "format=$(git rev-parse --show-object-format) || exit 2",
  "tmp=$(mktemp -d) || exit 2",
  "trap 'rm -rf -- \"$tmp\"' EXIT",
  "unset GIT_DIR GIT_WORK_TREE GIT_COMMON_DIR GIT_INDEX_FILE GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS GIT_CONFIG_SYSTEM GIT_ATTR_SOURCE GIT_NAMESPACE",
  "export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_COUNT=0 GIT_ATTR_NOSYSTEM=1",
  'git init --quiet --bare --template= --object-format="$format" "$tmp" || exit 2',
  'printf "%s\\n" "$objects" >"$tmp/objects/info/alternates" || exit 2',
  'git --git-dir="$tmp" merge-tree --write-tree "$1" "$2" >/dev/null',
  'case $? in 0) printf "clean\\n";; 1) printf "conflict\\n";; *) exit 2;; esac',
].join("\n");

const ALIAS = "orkestrator-pr-merge-check";
const ALIAS_CONFIG = `alias.${ALIAS}=!check() {\n${HOST_MERGE_SCRIPT}\n}; check`;

export const prMergeCheckArgs = (base: string, head: string): string[] => [
  "-c",
  ALIAS_CONFIG,
  ALIAS,
  base,
  head,
];

// The agent and system publisher use the same preflight and result semantics.
const shellQuote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
export const PR_MERGE_CHECK_SHELL = `git -c ${shellQuote(ALIAS_CONFIG)} ${ALIAS} "$base_sha" "$head_sha"`;

const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

type MergeTarget = {
  shell: Pick<GraphEnvironmentShell, "git" | "remoteGit">;
  environment: Environment;
  signal?: AbortSignal;
};

async function readRemoteCommit(target: MergeTarget, branch: string) {
  const ref = `refs/heads/${branch}`;
  const output = await target.shell.remoteGit(
    target.environment,
    "ls-remote",
    ["--exit-code", "origin", ref],
    { signal: target.signal },
  );
  const [sha, name, extra] = output.trim().split(/\s+/);
  if (!sha || !FULL_COMMIT.test(sha) || name !== ref || extra) {
    throw new Error("The remote did not return an exact branch commit");
  }
  return sha;
}

/** Check the exact fetched base without inheriting checkout-local merge drivers. */
export async function checkPullRequestMerge(
  target: MergeTarget,
  base: string,
  branch: string,
  head: string,
  pushed: boolean,
): Promise<"clean" | "conflict"> {
  const { shell, environment, signal } = target;
  const options = { signal };
  if (!FULL_COMMIT.test(head)) throw new Error("Expected the full workspace commit");
  // The same names a pull request may target (`+`, `@`, up to 255
  // characters); Git's own ref rules below refuse the rest.
  if (base === branch || !isSafeReviewTargetBranch(base)) {
    throw new Error("The pull request needs a valid base distinct from the workspace branch");
  }
  await shell.git(environment, ["check-ref-format", `refs/heads/${base}`], options);
  if (pushed && (await readRemoteCommit(target, branch)) !== head) {
    throw new Error("The published head no longer matches the workspace commit");
  }
  const sha = await readRemoteCommit(target, base);
  // An explicit, exact fetch paired with the advertised SHA avoids a stale
  // tracking ref and detects a move during the fetch. Refuse if the server
  // will no longer serve that commit.
  await shell.remoteGit(
    environment,
    "fetch",
    ["--no-tags", "--no-write-fetch-head", "--refmap=", "origin", sha],
    options,
  );
  const result = (await shell.git(environment, prMergeCheckArgs(sha, head), options)).trim();
  if (result !== "clean" && result !== "conflict") {
    throw new Error("Unexpected merge check result");
  }
  if ((await readRemoteCommit(target, base)) !== sha) {
    throw new Error("The base branch moved during the pull request check");
  }
  if (pushed && (await readRemoteCommit(target, branch)) !== head) {
    throw new Error("The published head moved during the pull request check");
  }
  return result;
}

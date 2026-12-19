import { coordinatorMainConversation } from "@orkestrator/protocol/coordinator";
import { parseGitHubPullRequestLink } from "@orkestrator/protocol/github-pull-requests";
import { createLogger } from "@orkestrator/protocol/logger";
import {
  type CommandContext,
  asNonBlankString,
  withGitHubToken,
  refreshMonitoredPullRequest,
} from "../commands/index.js";
import {
  verifyMergeCandidate,
  readReadyMerge,
  mergeGitHubPullRequest,
  type GitHubFetch,
} from "../git/index.js";
import { actionHash, withCoordinatorReceipt, type CoordinatorCaller } from "./action-scope.js";
import { projectPullUrl } from "./merge-request.js";

const log = createLogger("coordinator");

async function authorizeMerge(
  { storage }: CommandContext,
  caller: CoordinatorCaller,
  number: number,
) {
  const { projectId, coordinatorId, conversationId } = caller;
  const mode = (await storage.getRepositoryConfig(projectId)).authorizedMerge;
  if (mode !== "on-request" && mode !== "autonomous")
    throw new Error("Authorized merge is Off. This project does not allow coordinator merges.");
  const workspace = await storage.coordinators.getCoordinatorWorkspaceById(coordinatorId);
  const conversation = workspace && coordinatorMainConversation(workspace);
  if (
    workspace?.projectId !== projectId ||
    workspace.lifecycleState !== "ready" ||
    conversation?.id !== conversationId ||
    conversation.startupError
  )
    throw new Error("Only this project's main coordinator may merge.");
  const url = await projectPullUrl(storage, projectId, number);
  if (!url) throw new Error("Expected a pull request in this project's GitHub repository.");
  const matches = (value: unknown) =>
    typeof value === "string" && value.toLowerCase() === url.toLowerCase();
  if (mode === "on-request") {
    if (conversation.lastTurnOrigin !== "user" || !matches(conversation.requestedMergeUrl))
      throw new Error(`On request requires a direct user message such as “Merge PR #${number}”.`);
  } else {
    const follows = await storage.coordinators.listCoordinatorWorkflowAssociations(projectId);
    const owned = follows.some(
      (item) =>
        item.coordinatorId === coordinatorId &&
        item.kind === "pull-request" &&
        !item.pending &&
        item.pullRequest &&
        ["create-pr", "multi-review", "build-pipeline"].includes(item.pullRequest.source) &&
        matches(item.pullRequest.prUrl),
    );
    if (
      !owned &&
      !(await storage.listBuildPipelines(projectId)).some((pipeline) => {
        const snapshot = pipeline.snapshot as
          { phase?: string; shippedPullRequestUrl?: string } | undefined;
        return (
          pipeline.projectId === projectId &&
          snapshot?.phase === "complete" &&
          matches(snapshot.shippedPullRequestUrl)
        );
      })
    )
      throw new Error(
        "Autonomous merge requires a PR raised by this project's coordinator or build pipeline.",
      );
  }
  return { url, mode };
}

export async function mergeCoordinatorPr(
  context: CommandContext,
  caller: CoordinatorCaller,
  number: number,
  fetchImpl?: GitHubFetch,
) {
  const { url, mode } = await authorizeMerge(context, caller, number);
  const ref = parseGitHubPullRequestLink(url);
  if (!ref) throw new Error("Invalid project pull request.");
  // GitHub merges a PR once. Keep its result in the project's coordinator
  // action receipts even when diagnostic logging is disabled.
  const result = await withCoordinatorReceipt(
    context,
    caller,
    {
      requestId: "merge-pr:" + actionHash(url),
      action: "merge-pr",
      payload: { url },
    },
    () =>
      withGitHubToken(context, async (token) => {
        const options = { fetchImpl, cache: null };
        const input = await readReadyMerge(token, ref, options);
        const result = await mergeGitHubPullRequest(
          token,
          ref,
          { ...input, deleteBranch: false },
          {
            ...options,
            beforeMerge: async (latest) => {
              const candidate = verifyMergeCandidate(ref, latest);
              if (candidate.expectedHeadSha !== input.expectedHeadSha || !candidate.mergeable)
                throw new Error("The PR changed or is no longer ready. Check GitHub again.");
              const current = await authorizeMerge(context, caller, number);
              if (
                current.url !== url ||
                current.mode !== mode ||
                (await context.storage.getRepositoryConfig(caller.projectId)).authorizedMerge !==
                  mode
              )
                throw new Error("Project or merge permission changed. Check the PR again.");
            },
          },
        );
        if (!result.merged || !result.sha)
          throw new Error(
            result.message ?? "GitHub did not confirm the merge commit. Check the pull request.",
          );
        const receipt = { url, method: input.method, sha: result.sha };
        log.info("pr.merged", { ...caller, mode, number, method: input.method, sha: result.sha });
        void refreshMonitoredPullRequest(ref, context);
        return receipt;
      }),
  );
  return {
    url,
    method: asNonBlankString(result.method, "merge method"),
    sha: asNonBlankString(result.sha, "merge commit"),
  };
}

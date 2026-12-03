import type { AnyCommandDef } from "@orkestrator/protocol/contract/command";
import {
  addGitHubIssueCommentCommand,
  closeGitHubIssueCommand,
  getGitHubIssueCommand,
  getGitHubIssuesCommand,
  postGitHubCompletionCommentCommand,
  updateGitHubIssueCommand,
  updateGitHubIssueCommentCommand,
  updateGitHubIssueStatusCommand,
} from "@orkestrator/protocol/contract/domains/pull-requests";
import { ASYNC_HANDLER } from "./registry-async-decode.js";
import type {
  CommandRegistrar,
  DefinedCommandHandler,
  RegistryDependencies,
} from "./registry-types.js";
import {
  closeGitHubIssue,
  getGitHubIssue,
  listGitHubIssues,
  postGitHubIssueComment,
  sanitizeGitHubError,
  updateGitHubIssue,
  updateGitHubIssueComment,
  updateGitHubIssueStatus,
} from "../git/index.js";
import { postRecordedGitHubCompletionComment } from "../github-completion-comments.js";
import { asString, requireGitHubProject, asGitHubIssueStatus, asNumber } from "./helpers.js";

/**
 * A project's GitHub issues, registered with their `pull-requests`
 * definitions (plan item 7006). The handlers are `async`, so a refused
 * argument is still a rejection.
 */
export function registerGitHubCommands(
  registerCommand: CommandRegistrar,
  _dependencies: RegistryDependencies,
): void {
  const register = <C extends AnyCommandDef>(def: C, handler: DefinedCommandHandler<C>) =>
    registerCommand(def, handler, ASYNC_HANDLER);
  register(
    postGitHubCompletionCommentCommand,
    async (
      { pipelineId, projectId, repositoryOwner, repositoryName, issueNumber, body, outcome },
      context,
    ) =>
      postRecordedGitHubCompletionComment(
        context.storage,
        context.runtime.integrationLocks,
        (targetProjectId) => requireGitHubProject(context, targetProjectId),
        {
          pipelineId: asString(pipelineId, "pipelineId"),
          projectId: asString(projectId, "projectId"),
          repositoryOwner: asString(repositoryOwner, "repositoryOwner"),
          repositoryName: asString(repositoryName, "repositoryName"),
          issueNumber: asNumber(issueNumber, "issueNumber"),
          body: asString(body, "body"),
          ...(outcome ? { outcome } : {}),
        },
      ),
  );
  register(getGitHubIssuesCommand, async ({ projectId }, context) => {
    const target = await requireGitHubProject(context, asString(projectId, "projectId"));
    try {
      return await listGitHubIssues(
        context.runtime.integrationLocks,
        target.token,
        target.repository,
      );
    } catch (error) {
      throw new Error(sanitizeGitHubError(error, target.token));
    }
  });
  register(getGitHubIssueCommand, async ({ projectId, issueNumber }, context) => {
    const target = await requireGitHubProject(context, asString(projectId, "projectId"));
    try {
      return await getGitHubIssue(
        target.token,
        target.repository,
        asNumber(issueNumber, "issueNumber"),
      );
    } catch (error) {
      throw new Error(sanitizeGitHubError(error, target.token));
    }
  });
  register(updateGitHubIssueCommand, async ({ projectId, issueNumber, title, body }, context) => {
    const target = await requireGitHubProject(context, asString(projectId, "projectId"));
    try {
      return await updateGitHubIssue(
        target.token,
        target.repository,
        asNumber(issueNumber, "issueNumber"),
        { title: asString(title, "title"), body: asString(body, "body") },
      );
    } catch (error) {
      throw new Error(sanitizeGitHubError(error, target.token));
    }
  });
  register(updateGitHubIssueStatusCommand, async ({ projectId, issueNumber, status }, context) => {
    const target = await requireGitHubProject(context, asString(projectId, "projectId"));
    try {
      return await updateGitHubIssueStatus(
        context.runtime.integrationLocks,
        target.token,
        target.repository,
        asNumber(issueNumber, "issueNumber"),
        asGitHubIssueStatus(status),
      );
    } catch (error) {
      throw new Error(sanitizeGitHubError(error, target.token));
    }
  });
  register(closeGitHubIssueCommand, async ({ projectId, issueNumber }, context) => {
    const target = await requireGitHubProject(context, asString(projectId, "projectId"));
    try {
      return await closeGitHubIssue(
        target.token,
        target.repository,
        asNumber(issueNumber, "issueNumber"),
      );
    } catch (error) {
      throw new Error(sanitizeGitHubError(error, target.token));
    }
  });
  register(addGitHubIssueCommentCommand, async ({ projectId, issueNumber, body }, context) => {
    const target = await requireGitHubProject(context, asString(projectId, "projectId"));
    try {
      return await postGitHubIssueComment(
        target.token,
        target.repository,
        asNumber(issueNumber, "issueNumber"),
        asString(body, "body"),
      );
    } catch (error) {
      throw new Error(sanitizeGitHubError(error, target.token));
    }
  });
  register(
    updateGitHubIssueCommentCommand,
    async ({ projectId, issueNumber, commentId, body }, context) => {
      const target = await requireGitHubProject(context, asString(projectId, "projectId"));
      try {
        return await updateGitHubIssueComment(
          target.token,
          target.repository,
          asNumber(issueNumber, "issueNumber"),
          asNumber(commentId, "commentId"),
          asString(body, "body"),
        );
      } catch (error) {
        throw new Error(sanitizeGitHubError(error, target.token));
      }
    },
  );
}

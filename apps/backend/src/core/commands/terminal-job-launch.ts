import { createHash } from "node:crypto";
import { STARTUP_AGENT_TAB_ID } from "@orkestrator/protocol/tab-initial-prompt";
import type { ArgsOf } from "@orkestrator/protocol/contract/command";
import { launchTerminalJobCommand } from "@orkestrator/protocol/contract/domains/terminals";
import { isLaunchableTerminalJobTabType } from "@orkestrator/protocol/terminal-agent-launch";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import { PromptRejectedError } from "../agent-provider-contract.js";
import { tabOperation } from "../public-api/index.js";
import { stageShellLaunchNotes, withoutNotesReference } from "../terminal-project-notes.js";
import type { CommandContext } from "./context.js";
import { asNonBlankString, asOptionalString, asString } from "./helpers.js";
import type { RegistryDependencies } from "./registry-types.js";
import { createGitEnvironmentCommandRunner, writeEnvironmentReviewArtifact } from "./review.js";

/** The longest line one launch types, its newline included. */
const MAX_LAUNCH_CHARS = 500_000;

/** Another launch, or the user, already owns the live process on this tab. */
export class TerminalLaunchConflictError extends Error {
  constructor() {
    super("Another launch already owns this tab");
    this.name = "TerminalLaunchConflictError";
  }
}

export interface TerminalJobLaunchOptions {
  /** Runs immediately before the first external effect: tmux start or PTY bootstrap. */
  beforeEffect?: () => Promise<void>;
  /**
   * Succeed only when this call delivered the work itself. A live process an
   * earlier launch started is a conflict, never evidence of delivery.
   */
  requireFreshDelivery?: boolean;
}

/**
 * `launch_terminal_job`: publish a backend-managed tab and start its tmux
 * session or PTY. Tab actions call it directly with `options` so their ledger
 * stage moves to "launching" only at the effect and a reused live process is
 * refused instead of reported as delivered.
 */
export async function launchTerminalJob(
  args: ArgsOf<typeof launchTerminalJobCommand>,
  context: CommandContext,
  dependencies: RegistryDependencies,
  options: TerminalJobLaunchOptions = {},
) {
  const environmentId = asNonBlankString(args.environmentId, "environmentId");
  const requestId = asNonBlankString(args.requestId, "requestId");
  if (requestId.length > 256) throw new Error("requestId must be at most 256 characters");
  const requestedTabId = asOptionalString(args.tabId)?.trim();
  if (requestedTabId && requestedTabId.length > 256) {
    throw new Error("tabId must be at most 256 characters");
  }
  const tabType = asNonBlankString(args.tabType, "tabType");
  if (tabType !== "claude-tmux" && !isLaunchableTerminalJobTabType(tabType)) {
    throw new Error("Terminal job tab type is invalid");
  }
  const title = asOptionalString(args.title)?.trim();
  if (title && title.length > 200) throw new Error("title must be at most 200 characters");
  // Omitting `data` opens a shell that runs nothing. Reconnect uses it to give
  // an existing launched tab a new shell once the backend that owned its old
  // one has restarted: the renderer must not create a PTY for these tabs
  // itself, and running the original command again is not what was asked.
  const requested =
    tabType === "claude-tmux" || args.data === undefined ? undefined : asString(args.data, "data");
  // Without the project notes, which only a line for an agent can name.
  const ownData =
    requested === undefined || tabType === "plain" ? requested : withoutNotesReference(requested);
  if (ownData !== undefined && !ownData.trim()) throw new Error("data must not be blank");
  if (tabType !== "claude-tmux" && ownData === undefined && !requestedTabId) {
    throw new Error("data is required for a new terminal job");
  }
  if (ownData !== undefined && ownData.length > MAX_LAUNCH_CHARS) {
    throw new Error(`data must be at most ${MAX_LAUNCH_CHARS} characters`);
  }
  // The notes never cost the user a launch: a line they make too long does not name them.
  const data = requested !== undefined && requested.length > MAX_LAUNCH_CHARS ? ownData : requested;
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) throw new Error(`Environment not found: ${environmentId}`);
  if (environment.deletionRequestedAt || environment.lifecycleOperation === "deleting") {
    throw new Error("Environment is being deleted");
  }
  if (!isEnvironmentReadyForAgents(environment)) {
    throw new Error("Environment is not running with setup complete");
  }
  if (
    tabType !== "claude-tmux" &&
    environment.environmentType !== "local" &&
    !environment.containerId
  ) {
    throw new Error("Environment container is unavailable");
  }

  const jobId = createHash("sha256")
    .update(environmentId)
    .update("\0")
    .update(requestId)
    .digest("hex")
    .slice(0, 24);
  const tabId = requestedTabId || `terminal-job-${jobId}`;
  const execute = async (effect: TerminalJobLaunchOptions = {}) => {
    await context.storage.ensureTerminalJobTab({
      isReviewTab: args.isReviewTab === true,
      environmentId,
      tabId,
      type: tabType,
      title,
      activate: args.activateTab === "setup-handoff" ? "setup-handoff" : args.activateTab === true,
      // A shell-only restart is for a tab that is already open. Checking for
      // it here, inside the serialized layout mutation and before any PTY is
      // created, means a restart that raced the user closing the tab fails
      // instead of putting the tab back.
      ...(tabType !== "claude-tmux" && data === undefined ? { requireExistingTab: true } : {}),
      ...(tabType === "claude-tmux"
        ? {
            initialAgentModel: asOptionalString(args.model),
            initialReasoningEffort: asOptionalString(args.reasoningEffort),
            ...(typeof args.fastMode === "boolean" ? { initialFastMode: args.fastMode } : {}),
            ...(args.preventPlanMode === true ? { preventPlanMode: true } : {}),
          }
        : {}),
    });

    const invoke = async <T>(command: string, commandArgs: Record<string, unknown>): Promise<T> => {
      const handler = dependencies.commands.get(command);
      if (!handler) throw new Error(`Backend command is unavailable: ${command}`);
      return (await handler(commandArgs, context)) as T;
    };

    if (tabType === "claude-tmux") {
      const status = await invoke<{ running?: boolean } | null>("claude_tmux_status", {
        tabId,
        environmentId,
      });
      // A session already running here was started by another launch or by
      // the user. Its opening prompt is not evidence for this request.
      if (status?.running && effect.requireFreshDelivery && args.initialPrompt)
        throw new TerminalLaunchConflictError();
      if (!status?.running) {
        await effect.beforeEffect?.();
        await invoke("claude_tmux_start", {
          tabId,
          environmentId,
          initialPrompt: asOptionalString(args.initialPrompt),
          model: asOptionalString(args.model),
          effort: asOptionalString(args.reasoningEffort),
          ...(typeof args.fastMode === "boolean" ? { fastMode: args.fastMode } : {}),
        });
      }
      return { jobId, environmentId, tabId, tabType, status: "started" as const };
    }

    const trackEnvironmentActivity = tabType !== "plain";
    let created: { sessionId: string; created?: boolean; bootstrapped?: boolean };
    if (environment.environmentType === "local") {
      created = await invoke("create_local_terminal_session", {
        environmentId,
        terminalKey: tabId,
        cols: 80,
        rows: 24,
        trackEnvironmentActivity,
      });
      await invoke("start_local_terminal_session", { sessionId: created.sessionId });
    } else {
      created = await invoke("create_terminal_session", {
        containerId: environment.containerId,
        environmentId,
        terminalKey: tabId,
        cols: 80,
        rows: 24,
        trackEnvironmentActivity,
      });
      await invoke("start_terminal_session", { sessionId: created.sessionId });
    }
    if (data !== undefined) {
      // A PTY that already ran its bootstrap belongs to an earlier launch on
      // this tab. Matching data there does not mean this request delivered.
      if (effect.requireFreshDelivery && created.bootstrapped)
        throw new TerminalLaunchConflictError();
      const typed =
        tabType === "plain"
          ? data
          : await stageShellLaunchNotes(
              context.storage,
              environmentId,
              data,
              async (path, contents) => {
                const release = context.runtime.environments.fence.beginMutation(environmentId);
                try {
                  await writeEnvironmentReviewArtifact(
                    environment,
                    createGitEnvironmentCommandRunner(
                      environment,
                      context.runtime.environments.fence,
                    ),
                    path,
                    contents,
                  );
                } finally {
                  release();
                }
              },
            );
      await effect.beforeEffect?.();
      const bootstrapWith = (line: string) =>
        invoke<{ bootstrapped: boolean; duplicate?: boolean; matchesExisting?: boolean }>(
          "bootstrap_terminal_session",
          { sessionId: created.sessionId, data: line },
        );
      let bootstrap = await bootstrapWith(typed);
      if (bootstrap.duplicate && bootstrap.matchesExisting !== true && tabType !== "plain") {
        // This launch may have typed its line before with the other outcome for
        // the notes file. A shell that ran one only compares, so asking is safe.
        const other = typed === data ? withoutNotesReference(data) : data;
        if (other !== typed) bootstrap = await bootstrapWith(other);
      }
      if (!bootstrap.bootstrapped) throw new Error("Terminal job could not be started");
      if (bootstrap.duplicate && effect.requireFreshDelivery)
        throw new Error("Another launch bootstrapped this terminal first");
      if (bootstrap.duplicate && bootstrap.matchesExisting !== true) {
        throw new Error("Terminal job session was already bootstrapped by another owner");
      }
    }
    // Publish the backend-owned PTY identity only after it is ready to attach.
    // The renderer is intentionally forbidden from manufacturing a replacement
    // for these tabs, so the durable pane snapshot must carry the exact session.
    await context.storage.ensureTerminalJobTab({
      isReviewTab: args.isReviewTab === true,
      environmentId,
      tabId,
      type: tabType,
      title,
      // The first publish already handled the requested selection. By the time
      // bootstrap finishes the user may have moved elsewhere or closed this
      // tab, and the identity update must not override either action.
      activate: false,
      terminalSessionId: created.sessionId,
      existingOnly: true,
    });
    return {
      jobId,
      environmentId,
      tabId,
      tabType,
      sessionId: created.sessionId,
      status: "started" as const,
    };
  };
  if (args.activateTab !== "setup-handoff" || tabId !== STARTUP_AGENT_TAB_ID)
    return execute(options);
  // A setup sweep may run again after the PTY accepted the prompt but before
  // pendingAgentLaunch was consumed. Only the original admission may launch.
  const generation = environment.startupLaunchGeneration ?? 0;
  if (!environment.pendingAgentLaunch || requestId !== "startup-" + generation)
    throw new Error("Startup changed");
  const op = await tabOperation(
    context,
    dependencies,
    "launch",
    { environmentId, tabId },
    generation,
  );
  const { namespace, installationId } = await op.read(requestId);
  let conflict = false;
  const receipt = await op.start(
    {
      ...args,
      // The caller builds the line again for a retry, and by then the notes may
      // have come, gone or become readable. It is the same launch all the same.
      ...(ownData === undefined ? {} : { data: ownData }),
      environmentId,
      tabId,
      requestId,
      installationId,
      namespace,
    },
    async (_, advance) => {
      try {
        // The record reaches "launching" only immediately before the effect,
        // so a failure or restart before it is provably not submitted.
        await execute({ beforeEffect: () => advance("launching"), requireFreshDelivery: true });
      } catch (error) {
        if (error instanceof TerminalLaunchConflictError) conflict = true;
        throw error;
      }
      if (
        tabType === "claude-tmux" &&
        args.initialPrompt &&
        !(await context.runtime.tmux.sessions
          .get(environmentId, tabId)
          ?.openingPromptSubmitted(String(args.initialPrompt)))
      )
        throw new Error("Unconfirmed tmux submission");
    },
    // A generation that stopped before its effect is reclaimed and run again
    // under the same request; an uncertain one is never replayed.
    { reclaimNotSubmitted: true },
  );
  if (receipt.operation?.state === "succeeded")
    return { jobId, environmentId, tabId, tabType, status: "started" as const };
  if (receipt.operation?.actions.includes("refresh")) throw new Error("Startup still running");
  if (receipt.operation?.stage === "not-submitted" && !conflict)
    throw new Error("The startup launch did not start; the backend will retry.");
  throw new PromptRejectedError(
    conflict
      ? "Another session already owns the startup tab. Inspect it before sending any more work."
      : "Inspect the startup tab before sending any more work.",
  );
}

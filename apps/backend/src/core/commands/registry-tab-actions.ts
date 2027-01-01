import { turnPreventsPlanMode } from "@orkestrator/protocol/environment-interaction";
import { isRecord, paneLayoutLeaves } from "../storage/index.js";
import { setTimeout as delay } from "node:timers/promises";
import { isTmuxModeEnabled } from "@orkestrator/protocol/agent-settings";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import { ADDRESS_ALL_REVIEW_PROMPT } from "@orkestrator/protocol/git-workflow-prompts";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import {
  buildTerminalAgentLaunchCommand,
  isLaunchableTerminalJobTabType,
} from "@orkestrator/protocol/terminal-agent-launch";
import {
  listTabActionsCommand,
  finishSessionForkCommand,
  getTabActionCommand,
  startReviewedPromptCommand,
  startSessionForkCommand,
  startTabLaunchCommand,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { forkDestination, tabOperation, type Advance } from "../public-api/index.js";
import type { PublicOperationRecord } from "../public-api/index.js";
import { reviewedSource, sendReviewedPrompt } from "../reviewed-prompt.js";
import { withoutNotesReference, withShellLaunchNotes } from "../terminal-project-notes.js";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "./index.js";
import { launchTerminalJob } from "./terminal-job-launch.js";

function adopt(command: CommandContext, environmentId: string) {
  return async (row: PublicOperationRecord, advance: Advance) => {
    const fork = command.storage.publicOperations.pendingFork(row.operationId);
    if (!fork || !command.nativeAgents) throw new Error("Missing fork");
    const tabId = forkDestination(row);
    const logicalSessionKey = nativeTabLogicalSessionKey(environmentId, tabId);
    const { agent, sessionId: providerSessionId, controls, title } = fork;
    await advance("adopting");
    const existing = await command.storage.getNativeAgentSessionAfterMutations(
      nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
    );
    if (existing && existing.providerSessionId !== providerSessionId)
      throw new Error("Destination changed");
    if (!existing)
      await command.nativeAgents.adoptSession({
        environmentId,
        agent,
        logicalSessionKey,
        providerSessionId,
        controls,
        exclusiveToTab: true,
        origin: "interactive-native",
      });
    await command.storage.ensureNativeAgentJobTab({
      environmentId,
      agent,
      tabId,
      providerSessionId,
      title,
      activate: false,
    });
  };
}

export function registerTabActions(register: CommandRegistrar, dependencies: RegistryDependencies) {
  register(listTabActionsCommand, async (args, command) =>
    (await tabOperation(command, dependencies, "launch", { ...args, tabId: "environment" })).list(),
  );
  register(getTabActionCommand, async (args, command) =>
    (await tabOperation(command, dependencies, args.kind, args)).read(args.requestId),
  );
  register(finishSessionForkCommand, async (args, command) =>
    (await tabOperation(command, dependencies, "fork", args)).finishFork(
      args,
      adopt(command, args.environmentId),
    ),
  );
  register(startSessionForkCommand, async (args, command) => {
    const op = await tabOperation(command, dependencies, "fork", args);
    // The provider's editable draft goes only to the client whose call forked.
    // It is never stored with the receipt, so a replay falls back to the display.
    let draft: string | undefined;
    const receipt = await op.start(args, async (row, advance) => {
      const { identity, service } = await reviewedSource(command, args);
      if (args.messageId !== undefined && (!args.messageId.trim() || args.messageId.length > 1024))
        throw new Error("Invalid fork boundary");
      await advance("forking");
      const fork = await service.forkProjectionSession({
        ...identity,
        messageId: args.messageId,
        expectedSessionId: args.sessionId,
      });
      await command.storage.publicOperations.savePendingFork(row.operationId, {
        operationId: row.operationId,
        namespace: row.namespace,
        agent: identity.agent,
        sessionId: fork.sessionId,
        title: fork.title?.slice(0, 200),
        controls: fork.controls,
      });
      if (typeof fork.draft === "string" && fork.draft.length <= 500000) draft = fork.draft;
      await adopt(command, args.environmentId)(row, advance);
    });
    return receipt.operation?.state === "succeeded" && draft !== undefined
      ? { ...receipt, draft }
      : receipt;
  });
  register(startReviewedPromptCommand, async (args, command) => {
    const op = await tabOperation(command, dependencies, args.kind, args);
    return op.start(args, async (row, advance) => {
      const { environmentId, tabId, kind } = args;
      // Review owns the decision to create a review tab. This command only
      // submits the fixed follow-up on the still-bound conversation.
      if (kind !== "implement") {
        const layout = await command.storage.getPaneLayout(environmentId);
        const tab =
          layout &&
          paneLayoutLeaves(layout.root)
            .flatMap((leaf) => leaf.tabs)
            .find((item) => item.id === tabId);
        const type = kind === "address" ? "agent-native" : "claude-tmux";
        if (tab?.isReviewTab !== true || tab.type !== type)
          throw new Error("Review tab unavailable");
        if (kind === "address") {
          const data = tab.nativeAgentData;
          if (
            !isRecord(data) ||
            data.environmentId !== environmentId ||
            data.platform !== args.agent ||
            (data.sessionId && data.sessionId !== args.sessionId)
          )
            throw new Error("Review session changed");
        }
      }
      if (kind === "tmux-address") {
        const session = command.runtime.tmux.sessions.get(environmentId, tabId);
        if (!session || session.sessionId !== args.sessionId || args.agent !== "claude")
          throw new Error("Claude session changed");
        await advance("controls");
        await session.submitReviewed(command, args.messageId, ADDRESS_ALL_REVIEW_PROMPT, () =>
          advance("dispatching"),
        );
        return;
      }
      const prompt = kind === "implement" ? args.implementation : ADDRESS_ALL_REVIEW_PROMPT;
      await sendReviewedPrompt(
        command,
        { ...args, kind, prompt: prompt ?? "", requestId: row.operationId, by: "user" },
        advance,
      );
    });
  });
  register(startTabLaunchCommand, async (args, command) => {
    const op = await tabOperation(command, dependencies, "launch", args);
    return op.start(args, async (_, advance) => {
      const {
        environmentId,
        tabId,
        tabType,
        initialPrompt,
        model,
        reasoningEffort,
        fastMode,
        title,
        isReviewTab,
      } = args;
      if (tabType !== "claude-tmux" && !isLaunchableTerminalJobTabType(tabType))
        throw new Error("Unsupported terminal");
      if (
        tabType === "claude-tmux" &&
        !isTmuxModeEnabled((await command.storage.loadConfig()).global)
      )
        throw new Error("Tmux mode is disabled");
      if (tabType === "grok" && initialPrompt)
        throw new Error("Grok terminal cannot carry an opening prompt");
      const data =
        tabType === "plain"
          ? args.command
          : tabType === "claude-tmux"
            ? undefined
            : buildTerminalAgentLaunchCommand({
                tabType,
                initialPrompt: await withShellLaunchNotes(
                  command.storage,
                  environmentId,
                  initialPrompt,
                ),
                model,
                reasoningEffort,
                fastMode,
                // Only the app's own tab buttons reach this: a person opens it.
                preventPlanMode: turnPreventsPlanMode({
                  interactionMode: (await command.storage.getEnvironment(environmentId))
                    ?.interactionMode,
                  byPerson: true,
                }),
              });
      // `launchTerminalJob` leaves out project notes that make the line too long.
      const own = data && tabType !== "plain" ? withoutNotesReference(data) : data;
      if (
        !(tabType === "claude-tmux" ? initialPrompt : data)?.trim() ||
        (own ?? initialPrompt)!.length >= 500000
      )
        throw new Error("Invalid launch");
      await advance("waiting-ready");
      const until = Date.now() + 600000;
      for (;;) {
        const env = await command.storage.getEnvironment(environmentId);
        if (
          !env ||
          env.deletionRequestedAt ||
          Date.now() > until ||
          env.status === "stopped" ||
          env.status === "error"
        )
          throw new Error("Environment unavailable");
        if (isEnvironmentReadyForAgents(env)) break;
        await delay(500, undefined, { signal: command.runtime.tabLaunchShutdown.signal });
      }
      // The record moves to "launching" only at the effect itself, so a
      // failure before it is provably not submitted. A live process an earlier
      // launch started on this tab is refused rather than counted as delivery.
      await launchTerminalJob(
        {
          environmentId,
          tabId,
          tabType,
          requestId: args.requestId,
          title,
          model,
          reasoningEffort,
          fastMode,
          initialPrompt,
          isReviewTab,
          ...(data ? { data: data + "\n" } : {}),
        },
        command,
        dependencies,
        { beforeEffect: () => advance("launching"), requireFreshDelivery: true },
      );
      if (
        tabType === "claude-tmux" &&
        !(await command.runtime.tmux.sessions
          .get(environmentId, tabId)
          ?.openingPromptSubmitted(initialPrompt!))
      )
        throw new Error("Opening prompt was not confirmed");
    });
  });
}

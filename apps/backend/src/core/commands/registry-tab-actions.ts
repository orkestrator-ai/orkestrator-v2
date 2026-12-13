import { isRecord, paneLayoutLeaves } from "../storage/index.js";
import { stableTerminalKey } from "./terminal.js";
import { setTimeout as delay } from "node:timers/promises";
import { isTmuxModeEnabled } from "@orkestrator/protocol/agent-settings";
import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { isEnvironmentReadyForAgents } from "@orkestrator/protocol/environment-readiness";
import {
  APPROVE_PLAN_PROMPT,
  extractPlanMarkdown,
  implementPlanPrompt,
  ADDRESS_ALL_REVIEW_PROMPT,
} from "@orkestrator/protocol/git-workflow-prompts";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import {
  buildTerminalAgentLaunchCommand,
  isLaunchableTerminalJobTabType,
} from "@orkestrator/protocol/terminal-agent-launch";
import {
  listTabActionsCommand,
  finishSessionForkCommand,
  getTabActionCommand,
  reviewDigest,
  startReviewedPromptCommand,
  startSessionForkCommand,
  startTabLaunchCommand,
} from "@orkestrator/protocol/contract/domains/native-sessions";
import { nativeAgentSessionStorageKey } from "../native-agent/service-shared.js";
import { forkDestination, tabOperation, type Advance } from "../public-api/index.js";
import type { PublicOperationRecord } from "../public-api/index.js";
import type { CommandContext, CommandRegistrar, RegistryDependencies } from "./index.js";
import { resetAgentMailBudget } from "./registry-mail.js";

async function source(
  command: CommandContext,
  args: { agent: string; environmentId: string; tabId: string; sessionId: string },
) {
  const { environmentId, agent, tabId, sessionId } = args;
  if (!isAgentPlatform(agent) || !sessionId.trim() || !command.nativeAgents)
    throw new Error("Session unavailable");
  const logicalSessionKey = nativeTabLogicalSessionKey(environmentId, tabId);
  const session = await command.storage.getNativeAgentSessionAfterMutations(
    nativeAgentSessionStorageKey(environmentId, agent, logicalSessionKey),
  );
  if (
    !session ||
    session.providerSessionId !== sessionId ||
    session.executionPolicy === "coordinator-read-only" ||
    session.origin !== "interactive-native"
  )
    throw new Error("Session changed or cannot accept interactive work");
  const identity = { agent, environmentId, logicalSessionKey };
  const projection = await command.nativeAgents.getProjection(identity);
  if (
    !projection ||
    projection.sessionId !== sessionId ||
    projection.turn.phase !== "idle" ||
    projection.interactions.length
  )
    throw new Error("Session is no longer idle");
  return { identity, projection, session, service: command.nativeAgents };
}

interface PlanPart {
  toolName?: string;
  toolUseId?: string;
  toolState?: string;
  toolDenied?: boolean;
  toolArgs?: Record<string, unknown>;
  toolOutput?: string;
  detailRef?: string;
  toolArgsDetailRef?: string;
  sourceMessageId?: string;
  sourcePartId?: string;
}
interface ReviewRow {
  role?: string;
  id?: string;
  planReview?: boolean;
  parts?: PlanPart[];
}

// A card can precede the last assistant row. Resolve the newest plan in
// this turn, including a deferred tool body, before accepting the reviewed text.
async function confirmImplementation(
  target: Awaited<ReturnType<typeof source>>,
  messages: unknown[],
  implementation: string,
) {
  const rows = messages as ReviewRow[];
  const turn = rows.slice(rows.findLastIndex((row) => row.role === "user") + 1);
  const plans = turn.flatMap((row) =>
    row.role !== "assistant"
      ? []
      : (row.parts ?? []).flatMap((part, index) =>
          !part.toolDenied && /^create_?plan$/i.test(part.toolName ?? "")
            ? [{ part, index, row }]
            : [],
        ),
  );
  const latest = plans.at(-1);
  if (!latest) {
    if (implementation !== APPROVE_PLAN_PROMPT) throw new Error("Plan missing");
    return;
  }
  const { part, index, row } = latest;
  if (part.toolState === "failure" || part.toolState === "pending" || row.planReview === false)
    throw new Error("Plan unavailable");
  const detail = (detailRef: string) =>
    target.service.getProjectionToolDetails({ ...target.identity, detailRef });
  const args = part.toolArgsDetailRef
    ? (await detail(part.toolArgsDetailRef)).toolArgs
    : part.toolArgs;
  const output = part.detailRef ? (await detail(part.detailRef)).toolOutput : part.toolOutput;
  const body = extractPlanMarkdown(args, output);
  const key = part.toolUseId
    ? "tool:" + part.toolUseId
    : part.sourcePartId
      ? "source:" + JSON.stringify([part.sourceMessageId ?? row.id, part.sourcePartId])
      : "part:" + JSON.stringify([row.id, [index]]);
  // Revision numbers are local to complete history. The key and body are authoritative.
  const match = /^Exit plan mode and implement plan revision (\d+) /.exec(implementation);
  const expected = implementPlanPrompt(
    { key, revision: match ? Number(match[1]) : undefined },
    body,
  );
  if (!body.trim() || expected !== implementation) throw new Error("Plan changed");
}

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
    return op.start(args, async (row, advance) => {
      const { identity, service } = await source(command, args);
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
      await adopt(command, args.environmentId)(row, advance);
    });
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
        const type =
          kind === "address"
            ? "agent-native"
            : kind === "tmux-address"
              ? "claude-tmux"
              : args.agent;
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
      if (kind === "terminal-address") {
        const terminals = command.runtime.terminals;
        const id = args.sessionId;
        const config = terminals.sessionConfig(id);
        if (
          !config?.trackEnvironmentActivity ||
          config.environmentId !== environmentId ||
          !terminals.isBootstrapped(id)
        )
          throw new Error("Terminal unavailable");
        const key = stableTerminalKey(config.kind, environmentId, tabId)!;
        const current = () =>
          terminals.sessionIdForStableKey(key) === id &&
          args.messageId ===
            String(terminals.outputGeneration(id)) + ":" + String(terminals.outputRevision(id));
        if (!current()) throw new Error("Terminal changed");
        await advance("dispatching");
        const pty = terminals.process(id);
        if (!pty || !current()) throw new Error("Terminal changed");
        // A raw PTY has no message IDs. Its rendered output cursor names the reviewed screen.
        const line = ADDRESS_ALL_REVIEW_PROMPT.replace(/[\r\n]+/g, " ").trim() + "\r";
        pty.write(line);
        terminals.recordInputActivity(id, line, command);
        return;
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
      const target = await source(command, args);
      const { identity, projection, service, session } = target;
      const verify = async (view: typeof projection) => {
        const last = view.messages.findLast(
          (m) =>
            typeof m === "object" &&
            m &&
            "role" in m &&
            (m.role === "assistant" || m.role === "user"),
        ) as
          | { role?: string; id?: string; planReview?: boolean; parts?: { toolName?: string }[] }
          | undefined;
        if (
          view.sessionId !== args.sessionId ||
          view.turn.phase !== "idle" ||
          view.interactions.length ||
          last?.role !== "assistant" ||
          last.id !== args.messageId ||
          reviewDigest(last) !== args.reviewHash
        )
          throw new Error("The reviewed message changed");
        if (kind === "implement")
          await confirmImplementation(target, view.messages, args.implementation ?? "");
        if (
          kind === "implement" &&
          last.planReview !== true &&
          !(
            identity.agent === "cursor" &&
            last.planReview !== false &&
            last.parts?.some((p) => /^create_?plan$/i.test(p.toolName ?? ""))
          )
        )
          throw new Error("No plan to implement");
      };
      const prompt = kind === "implement" ? args.implementation : ADDRESS_ALL_REVIEW_PROMPT;
      if (!prompt?.trim() || prompt.length > 500000) throw new Error("Invalid prompt");
      await verify(projection);
      const inPlan = projection.composer?.selectedModeId === "plan";
      if (kind === "implement" && !inPlan) throw new Error("The plan was already closed");
      await advance("controls");
      const hasMode = projection.composer?.selectedModeId !== undefined;
      const updated = hasMode
        ? await service.updateProjectionControls({
            ...identity,
            expectedSessionId: args.sessionId,
            update: { mode: "build" },
          })
        : projection;
      if (!updated || (hasMode && updated.composer?.selectedModeId !== "build"))
        throw new Error("Build mode was not confirmed");
      await verify(updated);
      await resetAgentMailBudget(command, environmentId, identity.logicalSessionKey);
      await advance("dispatching");
      const outcome = await service.dispatchIntent({
        ...identity,
        prompt,
        requestId: row.operationId,
        requireProviderSessionId: args.sessionId,
        reviewedAfterRequestId: session.dispatchedRequestIds?.at(-1) ?? null,
        mode: "build",
        ...(hasMode ? { requireSessionMode: "build" as const } : {}),
        allowProviderCommands: false,
        userInteraction: true,
        model: updated.composer?.selectedModelId,
        reasoningEffort: updated.composer?.selectedReasoningId,
        fastMode: updated.composer?.fastModeEnabled ?? undefined,
      });
      if (outcome.outcome !== "accepted") {
        if (outcome.outcome === "rejected") await advance("rejected");
        throw new Error("Dispatch was not confirmed");
      }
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
                initialPrompt,
                model,
                reasoningEffort,
                fastMode,
              });
      if (
        !(tabType === "claude-tmux" ? initialPrompt : data)?.trim() ||
        (data ?? initialPrompt)!.length >= 500000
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
      await advance("launching");
      await op.context.invoke("launch_terminal_job", {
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
      });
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

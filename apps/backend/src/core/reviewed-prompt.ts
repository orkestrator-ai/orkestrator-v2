import { isAgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { reviewDigest } from "@orkestrator/protocol/contract/domains/native-sessions";
import {
  APPROVE_PLAN_PROMPT,
  extractPlanMarkdown,
  implementPlanPrompt,
} from "@orkestrator/protocol/git-workflow-prompts";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import { resetAgentMailBudget, type CommandContext } from "./commands/index.js";
import { nativeAgentSessionStorageKey } from "./native-agent/service-shared.js";

const PLAN_TOOL = /^create_?plan$/i;

export type ReviewedSource = Awaited<ReturnType<typeof reviewedSource>>;

export async function reviewedSource(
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
  type?: string;
  content?: string;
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
export interface ReviewRow {
  role?: string;
  id?: string;
  content?: string;
  planReview?: boolean;
  parts?: PlanPart[];
}

/**
 * The newest plan card of the current turn: a card can precede the last
 * assistant row. `markdown` loads a deferred tool body first.
 */
export function latestPlanCard(target: ReviewedSource, messages: unknown[]) {
  const rows = messages as ReviewRow[];
  const turn = rows.slice(rows.findLastIndex((row) => row.role === "user") + 1);
  const latest = turn
    .flatMap((row) =>
      row.role !== "assistant"
        ? []
        : (row.parts ?? []).flatMap((part, index) =>
            !part.toolDenied && PLAN_TOOL.test(part.toolName ?? "") ? [{ part, index, row }] : [],
          ),
    )
    .at(-1);
  if (!latest) return undefined;
  if (
    latest.part.toolState === "failure" ||
    latest.part.toolState === "pending" ||
    latest.row.planReview === false
  )
    throw new Error("Plan unavailable");
  const { part, index, row } = latest;
  const detail = (detailRef: string) =>
    target.service.getProjectionToolDetails({ ...target.identity, detailRef });
  return {
    key: part.toolUseId
      ? "tool:" + part.toolUseId
      : part.sourcePartId
        ? "source:" + JSON.stringify([part.sourceMessageId ?? row.id, part.sourcePartId])
        : "part:" + JSON.stringify([row.id, [index]]),
    markdown: async () => {
      const args = part.toolArgsDetailRef
        ? (await detail(part.toolArgsDetailRef)).toolArgs
        : part.toolArgs;
      const output = part.detailRef ? (await detail(part.detailRef)).toolOutput : part.toolOutput;
      return extractPlanMarkdown(args, output);
    },
  };
}

async function confirmImplementation(
  target: ReviewedSource,
  messages: unknown[],
  implementation: string,
) {
  const latest = latestPlanCard(target, messages);
  // The generic approval names no plan body. It is valid with no plan card, and
  // with a finished one: the pinned review card sends it when the structured
  // card's own actions are off screen. The review digest still binds the turn.
  if (implementation === APPROVE_PLAN_PROMPT) return;
  if (!latest) throw new Error("Plan missing");
  const body = await latest.markdown();
  // Revision numbers are local to complete history. The key and body are authoritative.
  const match = /^Exit plan mode and implement plan revision (\d+) /.exec(implementation);
  const expected = implementPlanPrompt(
    { key: latest.key, revision: match ? Number(match[1]) : undefined },
    body,
  );
  if (!body.trim() || expected !== implementation) throw new Error("Plan changed");
}

/** The newest user or assistant row. */
export function lastConversationRow(messages: unknown[]): ReviewRow | undefined {
  return messages.findLast(
    (m) =>
      typeof m === "object" && m && "role" in m && (m.role === "assistant" || m.role === "user"),
  ) as ReviewRow | undefined;
}

/** Whether this row ends a plan turn that waits for approval as a card, not a request. */
export function isPlanReviewRow(agent: string, row: ReviewRow | undefined): boolean {
  return (
    row?.role === "assistant" &&
    (row.planReview === true ||
      (agent === "cursor" &&
        row.planReview !== false &&
        row.parts?.some((part) => PLAN_TOOL.test(part.toolName ?? "")) === true))
  );
}

/**
 * Start the reviewed follow-up on a conversation that is still exactly as it
 * was read: the user's "Approve and build" and "Address all", and a
 * coordinator's acceptance of a plan card (`worker-plans.ts`). `advance`
 * reports "dispatching" just before the only step that can start work, and
 * "rejected" when that step provably started none.
 */
export async function sendReviewedPrompt(
  command: CommandContext,
  args: {
    environmentId: string;
    agent: string;
    tabId: string;
    sessionId: string;
    messageId: string;
    reviewHash: string;
    kind: "implement" | "address";
    prompt: string;
    requestId: string;
    by: "user" | "coordinator";
    /** The newest prompt when the plan was reviewed, for an answer decided earlier than this call. */
    afterRequestId?: string | null;
  },
  advance: (stage: "controls" | "dispatching" | "rejected") => Promise<void>,
): Promise<void> {
  const { kind, prompt, by } = args;
  const target = await reviewedSource(command, args);
  const { identity, projection, service, session } = target;
  const verify = async (view: typeof projection) => {
    const last = lastConversationRow(view.messages);
    if (
      view.sessionId !== args.sessionId ||
      view.turn.phase !== "idle" ||
      view.interactions.length ||
      last?.role !== "assistant" ||
      last.id !== args.messageId ||
      reviewDigest(last) !== args.reviewHash
    )
      throw new Error("The reviewed message changed");
    if (kind === "implement") await confirmImplementation(target, view.messages, prompt);
    if (kind === "implement" && !isPlanReviewRow(identity.agent, last))
      throw new Error("No plan to implement");
  };
  if (!prompt.trim() || prompt.length > 500000) throw new Error("Invalid prompt");
  await verify(projection);
  const startMode = projection.composer?.selectedModeId;
  // Build is accepted for a retry after an earlier attempt switched modes
  // and then failed before dispatch: verify() still binds the exact plan
  // message, its digest and body, so a closed or replaced plan is refused.
  if (kind === "implement" && startMode !== "plan" && startMode !== "build")
    throw new Error("The plan was already closed");
  await advance("controls");
  const hasMode = startMode !== undefined;
  let switched = false;
  let updated: typeof projection | null = projection;
  // Nothing was sent. Put Plan back so the review card, and with it a retry,
  // is offered again. Best effort: a failed revert leaves Build, which a retry
  // of the same plan also accepts.
  const restorePlan = async () => {
    if (switched && startMode === "plan")
      await service
        .updateProjectionControls({
          ...identity,
          expectedSessionId: args.sessionId,
          update: { mode: "plan" },
        })
        .catch(() => undefined);
  };
  try {
    if (hasMode && startMode !== "build") {
      updated = await service.updateProjectionControls({
        ...identity,
        expectedSessionId: args.sessionId,
        update: { mode: "build" },
      });
      switched = updated?.composer?.selectedModeId === "build";
    }
    if (!updated || (hasMode && updated.composer?.selectedModeId !== "build"))
      throw new Error("Build mode was not confirmed");
    await verify(updated);
    // A person acting in the tab starts a new mail budget; a coordinator does not.
    if (by === "user")
      await resetAgentMailBudget(command, identity.environmentId, identity.logicalSessionKey);
  } catch (error) {
    await restorePlan();
    throw error;
  }
  await advance("dispatching");
  const outcome = await service.dispatchIntent({
    ...identity,
    prompt,
    requestId: args.requestId,
    requireProviderSessionId: args.sessionId,
    reviewedAfterRequestId:
      args.afterRequestId !== undefined
        ? args.afterRequestId
        : (session.dispatchedRequestIds?.at(-1) ?? null),
    mode: "build",
    ...(hasMode ? { requireSessionMode: "build" as const } : {}),
    allowProviderCommands: false,
    ...(by === "user" ? { userInteraction: true } : {}),
    model: updated.composer?.selectedModelId,
    reasoningEffort: updated.composer?.selectedReasoningId,
    fastMode: updated.composer?.fastModeEnabled ?? undefined,
  });
  if (outcome.outcome !== "accepted") {
    // A retired request id means the provider lost the outcome of a
    // request it may have run: that is uncertain, never "not sent".
    if (outcome.outcome === "rejected" && !outcome.requestIdRetired) {
      await advance("rejected");
      // The user's own tab stays in Build, where their retry is one click away.
      // A coordinator's plan must stay readable as a waiting plan.
      if (by === "coordinator") await restorePlan();
    }
    throw new Error("Dispatch was not confirmed");
  }
}

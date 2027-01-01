import { createHash } from "node:crypto";
import {
  AGENT_INTERACTION_CONTRACT_VERSION,
  AGENT_INTERACTION_LIMITS,
  type AgentInteractionApplyOutcome,
  type AgentInteractionRequest,
  type AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import {
  AGENT_PLATFORM_LABELS,
  isAgentPlatform,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import {
  answerControllerWorkerPlanCommand,
  answerCoordinatorWorkerPlanCommand,
  readWorkerPlanCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import { reviewDigest } from "@orkestrator/protocol/contract/domains/native-sessions";
import {
  APPROVE_PLAN_PROMPT,
  implementPlanPrompt,
} from "@orkestrator/protocol/git-workflow-prompts";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  isPipelineWorkerTabId,
  pipelineWorkerSessionKey,
} from "@orkestrator/protocol/pipeline-worker-mail";
import { nativeTabLogicalSessionKey } from "@orkestrator/protocol/public-api-resources";
import {
  parseWorkerPlanDecision,
  planDecisions,
  planReturnedPrompt,
  WORKER_PLAN_MAX_CHARS,
  type PlanDecision,
  type WorkerPlanAnswer,
  type WorkerPlanDecisionInput,
  type WorkerPlanView,
} from "@orkestrator/protocol/worker-plans";
import {
  asNonBlankString,
  type CommandContext,
  type CommandRegistrar,
  type CoordinatorNodeTarget,
  type RegistryDependencies,
} from "./commands/index.js";
import {
  coordinatorNodeTarget,
  requireNodeWorkerPlans,
} from "./commands/registry-coordinator-nodes.js";
import {
  coordinatorCaller,
  withCoordinatorReceipt,
  type CoordinatorCaller,
} from "./coordinator/index.js";
import { nativeAgentSessionStorageKey } from "./native-agent/service-shared.js";
import { nativeTabsOfLayout } from "./public-api/index.js";
import {
  isPlanReviewRow,
  lastConversationRow,
  latestPlanCard,
  sendReviewedPrompt,
  type ReviewedSource,
} from "./reviewed-prompt.js";
import { steeredByPerson, steerSentByPerson } from "./storage/index.js";
import { optionalText, requireProjectWorker, surfaceRecord } from "./worker-surface-runs.js";

/**
 * A coordinator reads the plan a worker waits on, and accepts it or sends it
 * back (`docs/architecture/coordinator.md`, "Reading and answering a worker's
 * plan"). Two kinds of agent wait on a plan:
 *
 * - Claude and Grok pause the turn on a `plan-approval` request.
 * - Codex and Cursor end the turn; the tab then shows a plan card, and
 *   accepting it is a new Build turn (`reviewed-prompt.ts`, which the user's
 *   own button uses).
 *
 * OpenCode and Antigravity can plan but never ask for approval, and Pi has no
 * plan mode, so there is nothing to accept there and the read says so.
 *
 * Only plans: this never answers a command, file, tool or question request.
 * The answer names the exact plan (`planId`), so a plan that changed, expired
 * or was answered in the tab is `stale` and nothing is sent. Each answer is
 * written to the conversation before it is sent. An answer whose outcome is
 * unknown stays written as unconfirmed, and until the conversation's own record
 * shows it arrived, that plan takes no further answer from here: a plan still on
 * screen does not prove that the first one was lost.
 */

const log = createLogger("coordinator");

type JsonRecord = Record<string, unknown>;
type Run = <T>(context: CommandContext, command: string, args: JsonRecord) => Promise<T>;

/** What an answer to the waiting plan is sent to. */
type WaitingPlan =
  | { kind: "request"; request: AgentInteractionRequest }
  | {
      kind: "card";
      sessionId: string;
      messageId: string;
      reviewHash: string;
      /** The newest prompt when the card was read: an answer is refused once another one ran. */
      afterRequestId: string | null;
      /** The saved mode when the card was read, when that was Plan. */
      savedMode?: "plan";
      /** The prompt that starts exactly this plan. */
      implementation: string;
    };

interface PlanReading {
  view: WorkerPlanView;
  waiting?: WaitingPlan;
}

/** One agent tab, or one pipeline step, that can wait on a plan. */
interface PlanTarget {
  environmentId: string;
  tabId: string;
  agent: string;
  read(): Promise<PlanReading>;
  decisions(): Promise<PlanDecision[]>;
  record(planId: string, decision: PlanDecision | null): Promise<void>;
  /** Whether the conversation shows that this earlier, unconfirmed answer arrived. */
  arrived(decision: PlanDecision): Promise<boolean>;
  resolve(
    interactionId: string,
    resolution: AgentInteractionResolution,
  ): Promise<AgentInteractionApplyOutcome>;
}

/** The dispatch id of an answer to a plan card: the same answer never runs twice. */
function cardRequestId(planId: string, decision: PlanDecision["decision"]): string {
  return `plan-${decision === "accepted" ? "accept" : "return"}:${planId}`;
}

function planIdOf(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function agentLabel(agent: string): string {
  return isAgentPlatform(agent) ? AGENT_PLATFORM_LABELS[agent] : agent;
}

function bounded(text: string): Pick<WorkerPlanView, "text" | "chars" | "problem"> {
  return {
    text: text.slice(0, WORKER_PLAN_MAX_CHARS),
    chars: text.length,
    ...(text.length > WORKER_PLAN_MAX_CHARS
      ? {
          problem: `The plan is ${text.length} characters; only the first ${WORKER_PLAN_MAX_CHARS} are shown, so it cannot be accepted. Send it back for a shorter one, or leave it to the user.`,
        }
      : {}),
  };
}

/** The plan request this agent is paused on; an expired or answered one is none. */
export function waitingPlanRequest(
  interactions: readonly AgentInteractionRequest[],
  now = Date.now(),
): AgentInteractionRequest | undefined {
  return interactions.find(
    (request) =>
      request.kind === "plan-approval" &&
      request.state === "pending" &&
      (request.expiresAt === undefined ||
        request.hold?.heldAt !== undefined ||
        request.expiresAt > now),
  );
}

function requestReading(agent: string, request: AgentInteractionRequest): PlanReading {
  const { presentation } = request;
  const body = presentation.body ?? "";
  // A longer plan arrives cut, with its approval disabled; one that exactly
  // fills the limit is whole.
  const whole =
    presentation.planAvailable !== false &&
    presentation.confirmDisabled !== true &&
    body.trim().length > 0 &&
    body.length <= AGENT_INTERACTION_LIMITS.maxTextLength;
  return {
    view: {
      state: "waiting",
      agent,
      planId: planIdOf("request", request.sessionId, request.id, body),
      ...bounded(body),
      ...(whole
        ? {}
        : {
            problem: `${agentLabel(agent)} gave no plan that can be read whole, so it cannot be accepted. Send it back for a shorter one, or leave it to the user.`,
          }),
      ...(request.humanRequired
        ? { problem: `${agentLabel(agent)} says only a person may approve this plan.` }
        : {}),
      ...(request.expiresAt !== undefined && request.hold?.heldAt === undefined
        ? { expiresAt: request.expiresAt }
        : {}),
    },
    waiting: { kind: "request", request },
  };
}

/** Codex and Cursor: the turn is over and its last answer is the plan. */
async function cardReading(
  source: ReviewedSource,
  windowCut: boolean,
): Promise<PlanReading | null> {
  const { identity, projection } = source;
  const row = lastConversationRow(projection.messages);
  if (!projection.sessionId || !row?.id || !isPlanReviewRow(identity.agent, row)) return null;
  const card = latestPlanCard(source, projection.messages);
  const text = card
    ? await card.markdown()
    : (row.parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.content ?? "")
        .join("\n\n") ||
      (row.content ?? "");
  const reviewHash = reviewDigest(row);
  const problem = windowCut
    ? "Part of the plan is too large to read here, so it cannot be accepted. Send it back for a shorter one, or leave it to the user."
    : text.trim()
      ? undefined
      : `${agentLabel(identity.agent)} gave no plan text, so it cannot be accepted. Send it back, or leave it to the user.`;
  return {
    view: {
      state: "waiting",
      agent: identity.agent,
      planId: planIdOf("card", projection.sessionId, row.id, reviewHash, text),
      ...bounded(text),
      ...(problem ? { problem } : {}),
    },
    waiting: {
      kind: "card",
      sessionId: projection.sessionId,
      messageId: row.id,
      reviewHash,
      afterRequestId: source.session.dispatchedRequestIds?.at(-1) ?? null,
      ...(source.session.controls?.mode === "plan" ? { savedMode: "plan" as const } : {}),
      implementation: card ? implementPlanPrompt({ key: card.key }, text) : APPROVE_PLAN_PROMPT,
    },
  };
}

/** Planning, or in plan mode with nothing to accept. */
function idleReading(agent: string, planMode: boolean, active: boolean): PlanReading {
  if (planMode && active) return { view: { state: "planning", agent } };
  if (!planMode) return { view: { state: "none", agent } };
  return {
    view: {
      state: "none",
      agent,
      note:
        agent === "opencode" || agent === "antigravity"
          ? `${agentLabel(agent)} is in plan mode but never asks for a plan to be approved, so there is none to accept here. Read it with get_tab_transcript; send_prompt_to_tab with conversationMode build starts the work.`
          : "The tab is still in plan mode, but no plan is waiting: it expired, was withdrawn or was already answered. Ask for it again with send_prompt_to_tab, or start building with conversationMode build.",
    },
  };
}

function planModeOf(composer: unknown): boolean {
  const state = composer as
    { selectedModeId?: unknown; selectedExecutionProfileId?: unknown } | null | undefined;
  return state?.selectedModeId === "plan" || state?.selectedExecutionProfileId === "plan";
}

function tabTarget(
  context: CommandContext,
  environmentId: string,
  tabId: string,
  agent: AgentPlatform,
): PlanTarget {
  const identity = {
    environmentId,
    agent,
    logicalSessionKey: nativeTabLogicalSessionKey(environmentId, tabId),
  };
  const key = nativeAgentSessionStorageKey(environmentId, agent, identity.logicalSessionKey);
  const service = context.nativeAgents;
  if (!service) throw new Error("Agent sessions are unavailable on this node; nothing was sent.");
  const stored = () => context.storage.getNativeAgentSessionAfterMutations(key);
  /**
   * A person sent or redirected the newest turn, so its plan is theirs. A
   * redirect that is still unconfirmed counts: it may already have landed.
   */
  const ownedByUser = async (
    session: NonNullable<Awaited<ReturnType<typeof stored>>>,
  ): Promise<boolean> => {
    if (session.lastDispatchedTurn?.userInteraction) return true;
    if (session.pendingSteer && steerSentByPerson(session.pendingSteer)) return true;
    if (!session.pendingSteer?.sourceQueue) return false;
    const queue = await context.storage.getPromptQueue(`${agent}\0${identity.logicalSessionKey}`);
    return steeredByPerson(queue?.inFlight?.message);
  };
  return {
    environmentId,
    tabId,
    agent,
    decisions: async () => planDecisions((await stored())?.planDecisions),
    record: (planId, decision) =>
      context.storage.updateNativeAgentPlanDecision(key, planId, decision),
    arrived: async ({ planId, decision }) =>
      (await stored())?.dispatchedRequestIds?.includes(cardRequestId(planId, decision)) === true,
    resolve: async (interactionId, resolution) => {
      const outcome = await service.resolveProjectionInteraction({
        ...identity,
        interactionId,
        resolution,
      });
      if (outcome.result === "applied" && resolution.action === "answer") {
        // The tab's saved mode would otherwise put the next turn back in Plan.
        const session = await stored().catch(() => null);
        if (session?.controls?.mode === "plan")
          await context.storage
            .updateNativeAgentSessionControls(
              key,
              session.providerSessionId,
              { mode: "build" },
              async () => undefined,
            )
            .catch((error: unknown) =>
              log.warn("worker-plan.mode-not-saved", { error: formatLogError(error) }),
            );
      }
      return outcome;
    },
    read: async () => {
      // In this order: a prompt that starts in between makes the card look newer
      // than the session's newest prompt, so answering it is refused, never the reverse.
      const session = await stored();
      const projection = await service.getProjection(identity);
      if (!session || !projection) return { view: { state: "none", agent } };
      const request = waitingPlanRequest(projection.interactions);
      const idle = projection.turn.phase === "idle";
      const planMode = planModeOf(projection.composer);
      const reading = request
        ? requestReading(agent, request)
        : ((idle && planMode && projection.interactions.length === 0 && !session.pendingDispatch
            ? await cardReading(
                { identity, projection, session, service },
                Boolean(projection.messageWindow?.omittedParts),
              )
            : null) ?? idleReading(agent, planMode, !idle && projection.turn.phase !== "error"));
      const decisions = planDecisions(session.planDecisions);
      return {
        ...reading,
        view: {
          ...reading.view,
          ...(reading.waiting && (await ownedByUser(session))
            ? { ownedByUser: true as const }
            : {}),
          ...(decisions.length ? { decisions } : {}),
        },
      };
    },
  };
}

async function pipelineTarget(
  context: CommandContext,
  run: Run,
  environmentId: string,
  tabId: string,
): Promise<PlanTarget> {
  const plans = context.buildPipelines?.workerPlans;
  if (!plans) throw new Error("Build pipelines are unavailable on this node; nothing was sent.");
  const step = await plans.step(environmentId, tabId);
  if (!step)
    throw new Error(
      `No build pipeline step ${tabId} in that environment; call get_build_pipeline.`,
    );
  const { agent } = step;
  const decisions = async () =>
    planDecisions((await plans.step(environmentId, tabId))?.session.planDecisions);
  return {
    environmentId,
    tabId,
    agent,
    decisions,
    record: (planId, decision) => plans.recordDecision(environmentId, tabId, planId, decision),
    // A step only waits on requests, and its agent keeps no record of who answered one.
    arrived: async () => false,
    resolve: (interactionId, resolution) =>
      plans.resolve(environmentId, tabId, interactionId, resolution),
    read: async () => {
      const made = await decisions();
      const withDecisions = (reading: PlanReading): PlanReading => ({
        ...reading,
        view: { ...reading.view, ...(made.length ? { decisions: made } : {}) },
      });
      const request = waitingPlanRequest((await plans.pending(environmentId, tabId)) ?? []);
      if (request) return withDecisions(requestReading(agent, request));
      const current = await plans.step(environmentId, tabId);
      if (!current?.live) return withDecisions({ view: { state: "none", agent } });
      // The step's own mode: a live read of its agent, without its transcript.
      const projection = await run<JsonRecord | null>(
        context,
        "get_build_pipeline_session_projection",
        {
          pipelineId: step.pipelineId,
          sessionKey: step.session.sessionKey,
          omitMessages: true,
        },
      ).catch(() => null);
      const planning = planModeOf(projection?.composer);
      return withDecisions({ view: { state: planning ? "planning" : "none", agent } });
    },
  };
}

async function planTarget(
  context: CommandContext,
  run: Run,
  environmentId: string,
  tabId: string,
): Promise<PlanTarget> {
  if (isPipelineWorkerTabId(tabId)) return pipelineTarget(context, run, environmentId, tabId);
  const tab = nativeTabsOfLayout(await context.storage.getPaneLayout(environmentId)).find(
    (candidate) => candidate.tabId === tabId,
  );
  if (!tab)
    throw new Error(
      "That tab is not an agent tab of that environment, so its plans can only be answered in the tab.",
    );
  return tabTarget(context, environmentId, tabId, tab.agent);
}

/** The plan state of one agent tab here, for the mail its settled delegation sends. */
export async function readTabPlan(
  context: CommandContext,
  environmentId: string,
  tabId: string,
): Promise<WorkerPlanView | undefined> {
  const tab = nativeTabsOfLayout(await context.storage.getPaneLayout(environmentId)).find(
    (candidate) => candidate.tabId === tabId,
  );
  return tab && (await tabTarget(context, environmentId, tabId, tab.agent).read()).view;
}

/** Pause the countdown of the plan a tab waits on, so its coordinator has time to read it. */
export async function holdWorkerPlan(
  context: CommandContext,
  environmentId: string,
  tabId: string,
): Promise<void> {
  const tab = nativeTabsOfLayout(await context.storage.getPaneLayout(environmentId)).find(
    (candidate) => candidate.tabId === tabId,
  );
  if (!tab || !context.nativeAgents) return;
  const identity = {
    environmentId,
    agent: tab.agent,
    logicalSessionKey: nativeTabLogicalSessionKey(environmentId, tabId),
  };
  const projection = await context.nativeAgents.getProjection(identity);
  const request = projection && waitingPlanRequest(projection.interactions);
  if (request && request.hold?.heldAt === undefined)
    await context.nativeAgents.holdProjectionInteraction({
      ...identity,
      interactionId: request.id,
      held: true,
    });
}

function stale(reason: string): WorkerPlanAnswer {
  return { result: "stale", reason: `${reason} Nothing was sent.` };
}

function outcomeUnknown(): Error {
  return Object.assign(
    new Error(
      "It is not known whether the worker received this answer, and it was not sent again. Read the tab with get_tab_state and get_tab_transcript to see whether it started before doing anything else. If this plan is still waiting, leave it to the user: another answer from here is refused.",
    ),
    { code: "outcome-unknown" },
  );
}

/**
 * Send one answer. `false`: nothing reached the agent because the plan is no
 * longer the one that waits. Throws `outcome-unknown` when it may have.
 */
async function send(
  context: CommandContext,
  target: PlanTarget,
  waiting: WaitingPlan,
  input: WorkerPlanDecisionInput,
): Promise<boolean> {
  const accept = input.decision === "accept";
  if (waiting.kind === "request") {
    const { request } = waiting;
    const base = {
      version: AGENT_INTERACTION_CONTRACT_VERSION,
      interactionId: request.id,
      sessionId: request.sessionId,
    };
    const resolvedAt = Math.max(Date.now(), request.createdAt);
    let outcome: AgentInteractionApplyOutcome["result"];
    try {
      outcome = (
        await target.resolve(
          request.id,
          accept
            ? { ...base, action: "answer", answer: { ...base, answers: [] }, resolvedAt }
            : { ...base, action: "decline", feedback: input.comment, resolvedAt },
        )
      ).result;
    } catch (error) {
      log.warn("worker-plan.answer-failed", { error: formatLogError(error) });
      outcome = "provider-unavailable";
    }
    if (outcome === "applied") return true;
    if (outcome === "stale" || outcome === "already-resolved") return false;
    if (outcome === "rejected")
      throw new Error("The worker's agent refused the answer. Nothing was changed.");
    // The connection failed. A plan that still shows proves nothing: the answer
    // may be on its way to the agent, and another one would be a second answer.
    throw outcomeUnknown();
  }

  if (!isAgentPlatform(target.agent)) throw new Error("Session unavailable");
  const requestId = cardRequestId(input.planId, accept ? "accepted" : "returned");
  /** After a send that reached nobody: whether that is because the plan moved on. */
  const movedOn = async () => {
    const after = await target.read().catch(() => null);
    return after !== null && after.view.planId !== input.planId;
  };
  let mayHaveStarted = false;
  if (accept) {
    try {
      await sendReviewedPrompt(
        context,
        {
          environmentId: target.environmentId,
          tabId: target.tabId,
          agent: target.agent,
          sessionId: waiting.sessionId,
          messageId: waiting.messageId,
          reviewHash: waiting.reviewHash,
          kind: "implement",
          afterRequestId: waiting.afterRequestId,
          prompt: waiting.implementation,
          requestId,
          by: "coordinator",
        },
        async (stage) => {
          mayHaveStarted = stage === "dispatching";
        },
      );
      return true;
    } catch (error) {
      log.warn("worker-plan.accept-failed", { error: formatLogError(error) });
      if (mayHaveStarted) throw outcomeUnknown();
    }
    if (await movedOn()) return false;
    throw new Error("The worker did not start building. Nothing was sent; try again.");
  }

  // The user may have answered the card since it was read, and their Build turn
  // may even be over. What was reviewed must still be the newest thing there.
  const current = await target.read();
  if (
    current.waiting?.kind !== "card" ||
    current.view.planId !== input.planId ||
    current.waiting.afterRequestId !== waiting.afterRequestId
  )
    return false;

  const identity = {
    environmentId: target.environmentId,
    agent: target.agent,
    logicalSessionKey: nativeTabLogicalSessionKey(target.environmentId, target.tabId),
  };
  const outcome = await context
    .nativeAgents!.dispatchIntent({
      ...identity,
      prompt: planReturnedPrompt(input.comment ?? ""),
      requestId,
      requireProviderSessionId: waiting.sessionId,
      // Checked again under the session's lease, just before the send.
      reviewedAfterRequestId: waiting.afterRequestId,
      ...(waiting.savedMode ? { requireSessionMode: waiting.savedMode } : {}),
      mode: "plan",
      allowProviderCommands: false,
    })
    .catch((error: unknown) => {
      log.warn("worker-plan.return-failed", { error: formatLogError(error) });
      return null;
    });
  if (outcome?.outcome === "accepted") return true;
  if (outcome?.outcome === "rejected" && !outcome.requestIdRetired) {
    if (await movedOn()) return false;
    throw new Error(
      "The plan was not sent back. It is still waiting and nothing was sent; try again.",
    );
  }
  throw outcomeUnknown();
}

/** One answer at a time per tab, so two coordinators' calls cannot both send. */
const answering = new Map<string, Promise<unknown>>();

async function serially<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = answering.get(key) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  answering.set(key, next);
  try {
    return await next;
  } finally {
    if (answering.get(key) === next) answering.delete(key);
  }
}

/** Answer one plan where the worker lives. The caller has checked who may. */
export async function answerWorkerPlan(
  context: CommandContext,
  run: Run,
  where: { projectId: string; environmentId: string; tabId: string },
  input: WorkerPlanDecisionInput,
): Promise<WorkerPlanAnswer> {
  const environment = await requireProjectWorker(context, where.projectId, where.environmentId);
  return serially(`${environment.id}\0${where.tabId}`, async () => {
    const target = await planTarget(context, run, environment.id, where.tabId);
    const { planId } = input;
    const wanted = input.decision === "accept" ? "accepted" : "returned";
    const before = (await target.decisions()).find((entry) => entry.planId === planId);
    if (before?.unconfirmed) {
      // Only proof that it arrived settles it. Without that, no answer goes out.
      if (!(await target.arrived(before))) throw outcomeUnknown();
      delete before.unconfirmed;
      await target.record(planId, before).catch((error: unknown) => {
        log.warn("worker-plan.record-failed", { error: formatLogError(error) });
      });
    }
    if (before)
      return before.decision === wanted
        ? { result: wanted, planId, at: before.at, repeated: true }
        : stale(
            before.decision === "accepted"
              ? "That plan was already accepted."
              : "That plan was already sent back.",
          );
    const { view, waiting } = await target.read();
    if (!waiting || view.planId !== planId) {
      return stale(
        waiting
          ? "The plan changed after you read it. Read the new one with get_tab_state."
          : "That plan is no longer waiting: it was answered in the tab, expired, or its turn ended.",
      );
    }
    if (view.ownedByUser)
      throw new Error(
        "The user is planning in that tab: they sent the prompt this plan answers, so only they accept it or send it back. Nothing was sent.",
      );
    if (input.decision === "accept" && view.problem)
      throw new Error(`${view.problem} Nothing was sent.`);
    const decision: PlanDecision = {
      planId,
      decision: wanted,
      by: "coordinator",
      at: new Date().toISOString(),
    };
    await target.record(planId, { ...decision, unconfirmed: true });
    let applied: boolean;
    try {
      applied = await send(context, target, waiting, input);
    } catch (error) {
      if ((error as { code?: unknown }).code !== "outcome-unknown")
        await target.record(planId, null).catch(() => undefined);
      throw error;
    }
    if (!applied) {
      await target.record(planId, null).catch(() => undefined);
      return stale(
        "The plan was answered, replaced or withdrawn before your answer reached the worker.",
      );
    }
    // The agent has the answer; a failed note must not read as a failed answer.
    await target.record(planId, decision).catch((error: unknown) => {
      log.warn("worker-plan.record-failed", { error: formatLogError(error) });
    });
    return { result: wanted, planId, at: decision.at };
  });
}

/**
 * The work a coordinator may answer plans in: a tab it launched or prompted
 * (its delegation record says so, in any state) and a step of a pipeline it
 * started. Following someone else's pipeline is not starting it.
 */
async function requireOwnWork(
  context: CommandContext,
  caller: CoordinatorCaller,
  remote: CoordinatorNodeTarget | undefined,
  environmentId: string,
  tabId: string,
): Promise<void> {
  const associations = (
    await context.storage.coordinators.listCoordinatorWorkflowAssociations(caller.projectId)
  ).filter(
    (association) =>
      association.coordinatorId === caller.coordinatorId && association.nodeId === remote?.nodeId,
  );
  const sessionKey = pipelineWorkerSessionKey(tabId);
  if (sessionKey) {
    const pipelineId = sessionKey.slice(0, sessionKey.indexOf(":"));
    const record = remote
      ? await remote.call<{ snapshot?: unknown } | null>("get_build_pipeline", { pipelineId })
      : await context.storage.getBuildPipeline(pipelineId);
    const launchId = (record?.snapshot as { coordinatorLaunchId?: unknown } | undefined)
      ?.coordinatorLaunchId;
    if (
      associations.some(
        (association) => association.kind === "build-pipeline" && association.id === launchId,
      )
    )
      return;
    throw new Error(
      "This coordinator did not start that pipeline, so its plans are the user's to answer. Nothing was sent.",
    );
  }
  if (
    associations.some(
      (association) =>
        association.kind === "environment" &&
        association.resourceId === environmentId &&
        association.delegation?.workerTabId === tabId,
    )
  )
    return;
  throw new Error(
    "This coordinator did not launch or prompt that tab, so its plan is the user's to answer. Nothing was sent.",
  );
}

/** The answered tab works again, so this coordinator is owed its result. */
async function followAnsweredTab(
  context: CommandContext,
  run: Run,
  caller: CoordinatorCaller,
  nodeId: string | undefined,
  answered: { environmentId: string; tabId: string; planId: string; accepted: boolean },
): Promise<boolean> {
  const { environmentId, tabId } = answered;
  const open = await context.storage.coordinators.listOpenCoordinatorDelegations();
  if (
    open.some(
      (association) =>
        association.coordinatorId === caller.coordinatorId &&
        association.conversationId === caller.conversationId &&
        association.kind === "environment" &&
        association.nodeId === nodeId &&
        association.resourceId === environmentId &&
        association.delegation?.workerTabId === tabId,
    )
  )
    return true;
  try {
    const opened = await run<{ opened?: unknown }>(
      context,
      nodeId ? "open_coordinator_node_delegation" : "open_coordinator_delegation",
      {
        scope: caller,
        ...(nodeId ? { nodeId } : {}),
        environmentId,
        tabId,
        requestId: `plan:${answered.planId.slice(0, 40)}`,
        request: {
          summary: answered.accepted
            ? "Carry out the plan the coordinator accepted"
            : "Change the plan as the coordinator asked",
        },
      },
    );
    return opened?.opened === true;
  } catch (error) {
    log.warn("delegation.open-failed", { source: "worker-plan", error: formatLogError(error) });
    return false;
  }
}

export function registerWorkerPlanCommands(
  register: CommandRegistrar,
  dependencies: Pick<RegistryDependencies, "commands">,
): void {
  const run: Run = async <T>(context: CommandContext, command: string, args: JsonRecord) => {
    const handler = dependencies.commands.get(command);
    if (!handler) throw new Error(`Backend command is unavailable: ${command}`);
    return (await handler(args, context)) as T;
  };

  register(readWorkerPlanCommand, async (args, context) => {
    const environmentId = asNonBlankString(args.environmentId, "environmentId");
    const target = await planTarget(
      context,
      run,
      environmentId,
      asNonBlankString(args.tabId, "tabId"),
    );
    return (await target.read()).view;
  });

  register(answerCoordinatorWorkerPlanCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = surfaceRecord(args.input, "the plan answer");
    const requestId = asNonBlankString(input.requestId, "requestId");
    const tabId = asNonBlankString(input.tabId, "tabId").trim();
    const plan = parseWorkerPlanDecision(input.plan);
    const nodeId = optionalText(input.nodeId, "nodeId", 200);
    const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(
      caller.coordinatorId,
    );
    const conversation = workspace?.conversations.find((item) => item.id === caller.conversationId);
    // The capability check already keeps side agents out; this is the backstop.
    if (!conversation || conversation.role === "side")
      throw new Error("Only the main coordinator can accept a worker's plan or send it back");
    const remote =
      nodeId && nodeId !== (await context.nodes?.status())?.nodeId
        ? await coordinatorNodeTarget(context, caller, nodeId)
        : undefined;
    if (remote) requireNodeWorkerPlans(context, remote);
    const environment = remote
      ? await remote.environment(asNonBlankString(input.environmentId, "environmentId"))
      : await requireProjectWorker(context, caller.projectId, input.environmentId);
    const environmentId = String(environment.id);
    await requireOwnWork(context, caller, remote, environmentId, tabId);
    return withCoordinatorReceipt(
      context,
      caller,
      {
        requestId,
        action: "answer-worker-plan",
        payload: { environmentId, tabId, plan, ...(remote ? { nodeId: remote.nodeId } : {}) },
      },
      async () => {
        const answer = remote
          ? await remote.call<WorkerPlanAnswer>(
              "answer_controller_worker_plan",
              { projectId: remote.projectId, environmentId, tabId, plan },
              `plan:${plan.planId}:${plan.decision}`,
            )
          : await answerWorkerPlan(
              context,
              run,
              { projectId: caller.projectId, environmentId, tabId },
              plan,
            );
        const result = {
          environmentId,
          tabId,
          ...(remote ? { nodeId: remote.nodeId } : {}),
          ...answer,
        };
        if (answer.result === "stale" || isPipelineWorkerTabId(tabId)) return result;
        return {
          ...result,
          wakeOwed: await followAnsweredTab(context, run, caller, remote?.nodeId, {
            environmentId,
            tabId,
            planId: plan.planId,
            accepted: answer.result === "accepted",
          }),
        };
      },
      { keepUnsaved: true },
    ) as Promise<WorkerPlanAnswer & JsonRecord>;
  });

  register(answerControllerWorkerPlanCommand, (args, context) =>
    answerWorkerPlan(
      context,
      run,
      {
        projectId: asNonBlankString(args.projectId, "projectId"),
        environmentId: asNonBlankString(args.environmentId, "environmentId"),
        tabId: asNonBlankString(args.tabId, "tabId"),
      },
      parseWorkerPlanDecision(args.plan),
    ),
  );
}

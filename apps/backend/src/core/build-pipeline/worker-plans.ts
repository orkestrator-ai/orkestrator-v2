/**
 * A plan one pipeline step waits on, for the coordinator that started the
 * pipeline (`core/worker-plans.ts`). Every other request of an unattended step
 * is still refused by {@link BuildPipelineInteractions}; a plan is too, unless
 * a coordinator started the pipeline and so can answer it.
 */
import {
  UNATTENDED_AGENT_INTERACTION_POLICY,
  type AgentInteractionApplyOutcome,
  type AgentInteractionPolicy,
  type AgentInteractionRequest,
  type AgentInteractionResolution,
} from "@orkestrator/protocol/agent-interactions";
import {
  isActiveBuildPhase,
  isBuildPipeline,
  type BuildPipeline,
  type BuildPipelineAgent,
  type PipelineSession,
} from "@orkestrator/protocol/build-pipeline";
import { pipelineWorkerSessionKey } from "@orkestrator/protocol/pipeline-worker-mail";
import { withPlanDecision, type PlanDecision } from "@orkestrator/protocol/worker-plans";
import type { BuildPipelineContext } from "./context.js";
import type { BuildPipelineProvider } from "./provider.js";
import type { BuildPipelineAgents } from "./service-agents.js";
import { sessionAgent, sessionForCurrentPhase } from "./service-helpers.js";

/** A step waits this long for its coordinator; then the plan is refused, as an unattended one is. */
export const PIPELINE_PLAN_WAIT_MS = 60 * 60 * 1000;

const COORDINATED_POLICY: AgentInteractionPolicy = Object.freeze({
  ...UNATTENDED_AGENT_INTERACTION_POLICY,
  kinds: Object.freeze({
    ...UNATTENDED_AGENT_INTERACTION_POLICY.kinds,
    "plan-approval": "await-user",
  }),
});

/** Only a plan waits, only where a coordinator can answer it, and never in a read-only review. */
export function stageInteractionPolicy(
  pipeline: Pick<BuildPipeline, "coordinatorLaunchId">,
  readOnly: boolean,
): AgentInteractionPolicy {
  return pipeline.coordinatorLaunchId && !readOnly
    ? COORDINATED_POLICY
    : UNATTENDED_AGENT_INTERACTION_POLICY;
}

/**
 * Record, or clear, the plan the current step waits on. `false` once it has
 * waited too long: the caller then refuses it like any other request.
 */
export async function notePlanWait(
  ctx: Pick<BuildPipelineContext, "save">,
  pipeline: BuildPipeline,
  provider: BuildPipelineProvider,
  session: PipelineSession,
  request: AgentInteractionRequest | undefined,
  now = Date.now(),
): Promise<boolean> {
  const known = pipeline.planWaiting;
  if (!request) {
    if (known) {
      delete pipeline.planWaiting;
      await ctx.save(pipeline, pipeline.backendRevision);
    }
    return true;
  }
  if (known?.sessionKey === session.sessionKey && known.interactionId === request.id)
    return now - Date.parse(known.since) < PIPELINE_PLAN_WAIT_MS;
  // The agent stops waiting after a few minutes; the coordinator needs longer.
  await provider.interactions
    ?.holdInteraction?.(session.sdkSessionId, request.id, true)
    .catch(() => undefined);
  pipeline.planWaiting = {
    sessionKey: session.sessionKey,
    interactionId: request.id,
    since: new Date(now).toISOString(),
  };
  await ctx.save(pipeline, pipeline.backendRevision);
  return true;
}

export interface PipelinePlanStep {
  pipelineId: string;
  projectId: string;
  coordinatorLaunchId?: string;
  session: PipelineSession;
  agent: BuildPipelineAgent;
  /** The step is the running one and can still be answered. */
  live: boolean;
}

export class BuildPipelineWorkerPlans {
  constructor(
    private readonly ctx: BuildPipelineContext,
    private readonly agents: BuildPipelineAgents,
  ) {}

  private async pipelineFor(environmentId: string, tabId: string): Promise<BuildPipeline | null> {
    const sessionKey = pipelineWorkerSessionKey(tabId);
    // A session key starts with its pipeline's id, which holds no colon.
    const pipelineId = sessionKey?.slice(0, sessionKey.indexOf(":"));
    const record = pipelineId ? await this.ctx.storage.getBuildPipeline(pipelineId) : null;
    if (!record || record.environmentId !== environmentId || !isBuildPipeline(record.snapshot))
      return null;
    const pipeline = record.snapshot;
    pipeline.backendRevision = record.revision;
    return pipeline;
  }

  private stepOf(pipeline: BuildPipeline, tabId: string): PipelinePlanStep | null {
    const session = pipeline.sessions.find(
      (candidate) => candidate.sessionKey === pipelineWorkerSessionKey(tabId),
    );
    if (!session) return null;
    return {
      pipelineId: pipeline.id,
      projectId: pipeline.projectId,
      ...(pipeline.coordinatorLaunchId
        ? { coordinatorLaunchId: pipeline.coordinatorLaunchId }
        : {}),
      session,
      agent: sessionAgent(pipeline, session),
      live:
        isActiveBuildPhase(pipeline.phase) &&
        session.status === "running" &&
        sessionForCurrentPhase(pipeline)?.sessionKey === session.sessionKey,
    };
  }

  async step(environmentId: string, tabId: string): Promise<PipelinePlanStep | null> {
    const pipeline = await this.pipelineFor(environmentId, tabId);
    return pipeline ? this.stepOf(pipeline, tabId) : null;
  }

  /** What the step waits on now, straight from its agent. */
  async pending(environmentId: string, tabId: string): Promise<AgentInteractionRequest[] | null> {
    const pipeline = await this.pipelineFor(environmentId, tabId);
    const step = pipeline && this.stepOf(pipeline, tabId);
    if (!pipeline || !step) return null;
    if (!step.live) return [];
    const provider = await this.agents.provider(pipeline, step.agent);
    const snapshot = await provider.interactions?.listPendingInteractions(
      step.session.sdkSessionId,
    );
    return snapshot?.requests ?? [];
  }

  /** Under the pipeline's lock, so no supervisor pass refuses the plan while it is answered. */
  async resolve(
    environmentId: string,
    tabId: string,
    interactionId: string,
    resolution: AgentInteractionResolution,
  ): Promise<AgentInteractionApplyOutcome> {
    const step = await this.step(environmentId, tabId);
    if (!step) throw new Error("That pipeline step no longer exists");
    return this.ctx.withLock(step.pipelineId, async () => {
      const pipeline = await this.pipelineFor(environmentId, tabId);
      const current = pipeline && this.stepOf(pipeline, tabId);
      const stale: AgentInteractionApplyOutcome = {
        result: "stale",
        interactionId,
        sessionId: step.session.sdkSessionId,
        revision: 0,
      };
      // A refusal already on its way to the agent wins over a later answer.
      if (!pipeline || !current?.live || pipeline.pendingInteractionResolution) return stale;
      const provider = await this.agents.provider(pipeline, current.agent);
      if (!provider.interactions) return stale;
      return provider.interactions.resolveInteraction(
        current.session.sdkSessionId,
        interactionId,
        resolution,
      );
    });
  }

  async recordDecision(
    environmentId: string,
    tabId: string,
    planId: string,
    decision: PlanDecision | null,
  ): Promise<void> {
    const step = await this.step(environmentId, tabId);
    if (!step) {
      if (decision) throw new Error("That pipeline step no longer exists");
      return;
    }
    await this.ctx.withLock(step.pipelineId, async () => {
      const pipeline = await this.pipelineFor(environmentId, tabId);
      const session = pipeline?.sessions.find(
        (candidate) => candidate.sessionKey === step.session.sessionKey,
      );
      if (!pipeline || !session) throw new Error("That pipeline step no longer exists");
      session.planDecisions = withPlanDecision(session.planDecisions, planId, decision);
      if (decision && !decision.unconfirmed) delete pipeline.planWaiting;
      await this.ctx.save(pipeline, pipeline.backendRevision);
    });
  }
}

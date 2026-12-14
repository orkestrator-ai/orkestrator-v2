import { realpath } from "node:fs/promises";
import {
  coordinatorRuntimeId,
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";
import {
  AGENT_PLATFORMS,
  isAgentPlatform,
  normalizeAgentPlatforms,
  type AgentPlatform,
} from "@orkestrator/protocol/agent-platforms";
import type { CoordinatorProviderTier } from "@orkestrator/protocol/coordinator";
import type { StorageService } from "./storage/index.js";
import type { Environment } from "./models.js";
import {
  coordinatorPlatformAllowed,
  coordinatorProviderQualifications,
} from "./coordinator/index.js";

/** A platform that may run a read-only planning turn, and how strongly it is held to it. */
export interface PlanningAgentQualification {
  agent: AgentPlatform;
  tier: CoordinatorProviderTier;
  /** The caveat of a tier weaker than `enforced`, as the coordinator picker shows it. */
  reason?: string;
}

/**
 * The agents a planning turn may run on: the coordinator qualification table,
 * since planning runs on the coordinator's read-only bridge.
 */
export async function planningAgentQualifications(
  storage: Pick<StorageService, "loadConfig">,
): Promise<PlanningAgentQualification[]> {
  const { global } = await storage.loadConfig();
  const qualifications = coordinatorProviderQualifications({
    tierSetting: global.coordinatorProviderTiers,
    enabledPlatforms: normalizeAgentPlatforms(global.enabledAgentPlatforms),
  });
  return AGENT_PLATFORMS.flatMap((agent) => {
    const qualification = qualifications[agent];
    if (!qualification?.available) return [];
    return [
      {
        agent,
        tier: qualification.tier,
        ...(qualification.reason ? { reason: qualification.reason } : {}),
      },
    ];
  });
}

/**
 * The agent a planning request runs on when its caller named none (the
 * coordinator's `launch_feature_plan`): the plan's own agent while it is still
 * eligible, then Codex, then the first eligible agent. Throws when none is.
 */
export async function resolvePlanningAgent(
  storage: Pick<StorageService, "loadConfig">,
  preferred?: AgentPlatform,
): Promise<AgentPlatform> {
  const available = (await planningAgentQualifications(storage)).map((entry) => entry.agent);
  const agent =
    preferred && available.includes(preferred)
      ? preferred
      : available.includes("codex")
        ? "codex"
        : available[0];
  if (!agent) throw new Error("No agent is eligible for read-only planning on this host.");
  return agent;
}

// Dedicated read-only bridge namespace. No Coordinator mailbox, control
// credential, project-home registration or disposable environment.
export function featureRuntimeId(featureId: string, agent: AgentPlatform) {
  if (!/^[a-z0-9_-]+$/i.test(featureId)) throw new Error("Invalid feature id");
  return coordinatorRuntimeId("feature-" + featureId, agent);
}
export function isFeatureRuntime(id: string) {
  return coordinatorIdFromRuntimeId(id)?.startsWith("feature-") === true;
}

export async function featureRuntime(storage: StorageService, id: string) {
  const featureId = coordinatorIdFromRuntimeId(id)?.slice("feature-".length);
  const agent = coordinatorConversationIdFromRuntimeId(id);
  if (!featureId || !isAgentPlatform(agent) || featureRuntimeId(featureId, agent) !== id)
    throw new Error("Invalid planning runtime");
  const feature = await storage.kanban.getFeaturePlan(featureId);
  if (
    !feature ||
    feature.agent !== agent ||
    feature.codexEnvironmentId !== id ||
    !(await coordinatorPlatformAllowed(storage, agent))
  )
    throw new Error("Choose an available coordinator agent for planning.");
  const project = await storage.getProject(feature.projectId);
  if (!project?.localPath) throw new Error("Feature planning requires a local project checkout.");
  const environment: Environment = {
    id,
    projectId: feature.projectId,
    name: "Feature planning",
    branch: "",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: feature.createdAt,
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: await realpath(project.localPath),
    setupPhase: "ready",
    setupScriptsComplete: true,
  };
  return { environment, agent };
}

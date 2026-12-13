import { realpath } from "node:fs/promises";
import {
  coordinatorRuntimeId,
  coordinatorConversationIdFromRuntimeId,
  coordinatorIdFromRuntimeId,
} from "@orkestrator/protocol/coordinator";
import { isAgentPlatform, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { StorageService } from "./storage/index.js";
import type { Environment } from "./models.js";
import { coordinatorPlatformAllowed } from "./coordinator/index.js";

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

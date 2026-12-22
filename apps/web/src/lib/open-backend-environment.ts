import type { Environment } from "@/types";
import * as backend from "@/lib/backend";
import { backendApiForScope } from "@/lib/backend/client";
import { createProjectsEnvironmentsApi } from "@/lib/backend/projects-environments";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { environmentStore } from "@/stores/environmentStore";
import { uiStore } from "@/stores/uiStore";
import { noteNodeSelectionRecents } from "@/stores/windowSelectionStore";

/**
 * Selects an environment the backend created.
 *
 * Such an environment does not pass through the renderer's optimistic add
 * path. Selecting only the ID leaves App on the project board until a separate
 * environment-list announcement happens to arrive. Hydrate the targeted record
 * directly so opening also works while the sidebar is unmounted or after its
 * live event was missed.
 *
 * The selection happens at once. The promise is the record's read: null when
 * the environment is gone. The caller handles a rejection; the selection stays
 * useful, because live resource recovery can still supply the environment.
 */
export async function openBackendEnvironment(
  scope: NodeScope,
  projectId: string,
  environmentId: string,
): Promise<Environment | null> {
  const ui = scope.store(uiStore).getState();
  ui.setProjectCollapsed(projectId, false);
  ui.selectProjectAndEnvironment(projectId, environmentId);
  if (scope.role === "leaf") {
    noteNodeSelectionRecents({ nodeId: scope.nodeId, projectId, environmentId });
  }

  const environments = scope.store(environmentStore);
  const known = environments.getState().getEnvironmentById(environmentId);
  if (known) return known;
  const environment = await backendApiForScope(scope, createProjectsEnvironmentsApi, {
    getEnvironment: backend.getEnvironment,
  }).getEnvironment(environmentId);
  if (environment?.projectId === projectId) {
    const store = environments.getState();
    if (!store.getEnvironmentById(environmentId)) store.addEnvironment(environment);
  }
  return environment;
}

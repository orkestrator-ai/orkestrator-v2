/**
 * Opens an environment link clicked in a transcript
 * (`@orkestrator/protocol/environment-links`). The link's text is untrusted:
 * its IDs are looked up in what this window already knows, and only an exact
 * match on an available machine opens. Anything else opens nothing and says
 * why. Opening is navigation alone: it never starts an environment.
 */
import type { EnvironmentLinkTarget } from "@orkestrator/protocol/environment-links";
import { environmentHasDeletionTombstone } from "@orkestrator/protocol/node-summaries";
import { toast } from "sonner";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import type { WorkspaceLinkOrigin, WorkspaceWorkTarget } from "@/lib/federation/workspace-request";
import { noteDrawerNavigation } from "@/lib/mobile-shell";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { environmentStore } from "@/stores/environmentStore";

/** What the window knows about the environment a link names. */
type LinkedEnvironment =
  | { found: true; local: boolean; projectId: string; name: string; home: boolean }
  | { found: false; title: string; description?: string };

const NOTHING_OPENED = "Nothing was opened.";
const NOT_FOUND = {
  found: false,
  title: "That environment is not available",
  description: "It may have been deleted. Nothing was opened.",
} as const;

function beingDeleted(name: string): LinkedEnvironment {
  return { found: false, title: `${name} is being deleted`, description: NOTHING_OPENED };
}

function linkedEnvironment({ nodeId, environmentId }: EnvironmentLinkTarget): LinkedEnvironment {
  const portal = portalStore.getState();
  const commandScope = getWindowScope().commandScope();
  if (nodeId === portal.selfId || nodeId === commandScope.nodeId) {
    const { deletingEnvironments, getEnvironmentById } = commandScope
      .store(environmentStore)
      .getState();
    const environment = getEnvironmentById(environmentId);
    if (!environment) return NOT_FOUND;
    if (deletingEnvironments.has(environmentId) || environmentHasDeletionTombstone(environment))
      return beingDeleted(environment.name);
    return {
      found: true,
      local: true,
      projectId: environment.projectId,
      name: environment.name,
      home: environment.projectHome === true,
    };
  }
  const node = portal.nodes.find((candidate) => candidate.nodeId === nodeId);
  if (!node) {
    return portal.selfId && (portal.rosterKnown ?? portal.loaded)
      ? {
          found: false,
          title: "That environment is on a machine this window does not know",
          description: NOTHING_OPENED,
        }
      : {
          found: false,
          title: "Machines are still loading",
          description: "Try the link again in a moment.",
        };
  }
  const machine = node.view.displayName;
  if (!node.available)
    return { found: false, title: `${machine} is unavailable`, description: NOTHING_OPENED };
  const environment = node.environments.find(
    (candidate) => candidate.ref.environmentId === environmentId,
  );
  if (!environment) {
    return node.loadedAt === null
      ? {
          found: false,
          title: `${machine} is still loading`,
          description: "Try the link again in a moment.",
        }
      : { ...NOT_FOUND, title: `That environment is not available on ${machine}` };
  }
  if (environment.deleting) return beingDeleted(environment.name);
  return {
    found: true,
    local: false,
    projectId: environment.projectId,
    name: environment.name,
    home: environment.isProjectHome,
  };
}

export function openEnvironmentLink(target: EnvironmentLinkTarget): void {
  const environment = linkedEnvironment(target);
  if (!environment.found) {
    toast.info(
      environment.title,
      environment.description ? { description: environment.description } : undefined,
    );
    return;
  }
  const { projectId } = environment;
  const { nodeId, environmentId, tabId } = target;
  const previous = getWindowScope().selection.get();
  const workTarget: WorkspaceWorkTarget | undefined = tabId
    ? { type: "worker-tab", projectId, environmentId, tabId, reportMissingTab: true }
    : undefined;
  // On a phone the projects drawer gives way to the environment, as for a row.
  noteDrawerNavigation();
  openMachineWorkspace({
    connectionId: environment.local ? "" : nodeId,
    projectId,
    environmentId,
    title: environment.name,
    ...(environment.home ? { boardTab: "home" as const } : {}),
    ...(workTarget ? { workTarget } : {}),
    link: { previous },
  });
  // Another machine's workspace opens the tab itself once it has loaded.
  if (environment.local && workTarget) openCoordinatorWorkTarget(workTarget);
}

/**
 * The machine answered that the linked environment is gone, after its summary
 * here still listed it: go back to what the window showed.
 */
export function returnFromGoneEnvironmentLink(link: WorkspaceLinkOrigin): void {
  getWindowScope().select(link.previous);
  toast.info(NOT_FOUND.title, { description: NOT_FOUND.description });
}

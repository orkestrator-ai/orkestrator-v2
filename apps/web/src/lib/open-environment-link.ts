/**
 * Opens an environment link clicked in a transcript
 * (`@orkestrator/protocol/environment-links`), or the environment an open pull
 * request names (`PullRequestEnvironments`). A transcript link's text is untrusted:
 * its IDs are looked up in what this window already knows, and only an exact
 * match on an available machine opens. Anything else opens nothing and says
 * why. Opening is navigation alone: it never starts an environment.
 */
import type { EnvironmentLinkTarget } from "@orkestrator/protocol/environment-links";
import { toast } from "sonner";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import type { WorkspaceLinkOrigin, WorkspaceWorkTarget } from "@/lib/federation/workspace-request";
import { noteDrawerNavigation } from "@/lib/mobile-shell";
import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { portalStore } from "@/lib/portal/portal-store";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";

/** What the window knows about the environment a link names. */
type LinkedEnvironment =
  | { found: true; local: boolean; projectId: string; name: string; home: boolean }
  | { found: false; title: string; description?: string };

const NOTHING_OPENED = "Nothing was opened.";
const TRY_AGAIN = "Try the link again in a moment.";
const NOT_FOUND = {
  found: false,
  title: "That environment is not available",
  description: "It may have been deleted. Nothing was opened.",
} as const;

const beingDeleted = (name: string) =>
  ({ found: false, title: `${name} is being deleted`, description: NOTHING_OPENED }) as const;

/**
 * One of this machine's environments, once its project's list was read. Rows
 * from the list cache can name an environment that is gone, and one that is
 * missing says nothing until every project has answered.
 */
function localEnvironment(scope: NodeScope, environmentId: string): LinkedEnvironment {
  const environments = scope.store(environmentStore).getState();
  const environment = environments.getEnvironmentById(environmentId);
  const { hasLoaded, projects } = scope.store(projectStore).getState();
  const { authoritativeProjectIds, failedInitialProjectIds } = environments;
  const unread = (environment ? [environment.projectId] : projects.map(({ id }) => id)).filter(
    (projectId) => !authoritativeProjectIds.has(projectId),
  );
  if (unread.length > 0 || (!environment && !hasLoaded)) {
    return {
      found: false,
      title: unread.some((projectId) => failedInitialProjectIds.has(projectId))
        ? "This machine's environments could not be loaded"
        : "This machine is still loading",
      description: TRY_AGAIN,
    };
  }
  if (!environment) return NOT_FOUND;
  if (environments.isDeleting(environmentId)) return beingDeleted(environment.name);
  return {
    found: true,
    local: true,
    projectId: environment.projectId,
    name: environment.name,
    home: environment.projectHome === true,
  };
}

function linkedEnvironment({ nodeId, environmentId }: EnvironmentLinkTarget): LinkedEnvironment {
  const portal = portalStore.getState();
  const commandScope = getWindowScope().commandScope();
  if (nodeId === portal.selfId || nodeId === commandScope.nodeId)
    return localEnvironment(commandScope, environmentId);
  const node = portal.nodes.find((candidate) => candidate.nodeId === nodeId);
  if (!node) {
    return portal.selfId && (portal.rosterKnown ?? portal.loaded)
      ? {
          found: false,
          title: "That environment is on a machine this window does not know",
          description: NOTHING_OPENED,
        }
      : { found: false, title: "Machines are still loading", description: TRY_AGAIN };
  }
  const machine = node.view.displayName;
  if (!node.available)
    return { found: false, title: `${machine} is unavailable`, description: NOTHING_OPENED };
  const environment = node.environments.find(
    (candidate) => candidate.ref.environmentId === environmentId,
  );
  if (!environment) {
    if (node.loadedAt === null)
      return { found: false, title: `${machine} is still loading`, description: TRY_AGAIN };
    // The summary leaves environments out past a limit, so this one may exist.
    if (node.truncated)
      return {
        found: false,
        title: `That environment is not in this window's list for ${machine}`,
        description:
          "The list is incomplete because the machine has many environments. Open its project there to find it. Nothing was opened.",
      };
    return { ...NOT_FOUND, title: `That environment is not available on ${machine}` };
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

/**
 * Goes to the environment, or says why not. `onOpened` runs once it is on
 * show: at once for this machine, and for another only after that machine
 * confirmed it, so what it changes needs no undoing when the link is refused.
 */
export function openEnvironmentLink(target: EnvironmentLinkTarget, onOpened?: () => void): void {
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
    ? { type: "worker-tab", projectId, environmentId, tabId, link: true }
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
    link: { previous, ...(onOpened && !environment.local ? { onOpened } : {}) },
  });
  // Another machine's workspace opens the tab itself once it has loaded.
  if (!environment.local) return;
  if (workTarget) openCoordinatorWorkTarget(workTarget);
  onOpened?.();
}

/** Why another machine did not open the environment a link named. */
export type UnopenedEnvironmentLink =
  | { reason: "gone" }
  | { reason: "deleting"; name: string }
  /** Its machine did not say whether the environment exists. */
  | { reason: "unread" };

const COULD_NOT_CHECK = {
  title: "Could not check that environment",
  description: `Its machine did not answer. ${TRY_AGAIN}`,
} as const;

/**
 * The linked environment's own machine did not confirm it, though its summary
 * here listed it: go back to what the window showed, and say why.
 */
export function returnFromEnvironmentLink(
  link: WorkspaceLinkOrigin,
  outcome: UnopenedEnvironmentLink,
): void {
  getWindowScope().select(link.previous);
  const { title, description } =
    outcome.reason === "gone"
      ? NOT_FOUND
      : outcome.reason === "deleting"
        ? beingDeleted(outcome.name)
        : COULD_NOT_CHECK;
  toast.info(title, { description });
}

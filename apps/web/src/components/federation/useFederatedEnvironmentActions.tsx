import { getWindowScope } from "@/lib/node-scope/app-window-scope";
import { nativeAgentProjectionStore } from "@/stores/nativeAgentProjectionStore";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import type { WorkspaceWorkTarget } from "@/lib/federation/workspace-request";
import {
  claimSidebarAction,
  releaseSidebarAction,
  useSidebarActionStore,
} from "@/stores/sidebarActionStore";
import { toast } from "sonner";
import type { EnvironmentRowOpening } from "@/components/environments/environment-row-model";
import { markUnreadWorkRead } from "@/lib/mark-unread-work-read";
import { routedUnreadOwner } from "@/lib/portal/routed-unread-owner";
import { FEDERATED_LINK_PARAM, encodeResourceLink } from "@orkestrator/protocol/federation";
import { isMachineWritable, type MachineView } from "@/lib/federation/aggregate";
import type { FederatedEnvironment, FederatedProject } from "@/lib/federation/summaries";
import {
  forkFederatedEnvironment,
  restartFederatedEnvironment,
  startFederatedEnvironment,
  stopFederatedEnvironment,
} from "@/lib/federation/federated-actions";
import { OutcomeUnknownError, type PortalStore } from "@/lib/portal/portal-store";
import { incompatibilityNotice, updatableMachine } from "@/lib/federation/fleet-currency";
import { useUIStore } from "@/stores/uiStore";
import { noteDrawerNavigation } from "@/lib/mobile-shell";
import { useFederationScope } from "./FederationProvider";

export interface FederatedEnvironmentActions {
  busy: boolean;
  writable: boolean;
  /** Selects a row of this window's machine; switches to another machine's workspace. */
  open: () => void;
  /** As `open`, then brings the unread work the row shows to the front. */
  openUnread: (opening: EnvironmentRowOpening) => void;
  /** Clears, on its own machine, the unread work the row shows now. */
  markRead: () => void;
  /** As `open`, then shows one of its tabs (the one an attention line names). */
  openTab: (tabId: string, interactionId?: string) => void;
  copyLink: () => void;
  /** Opens the environment's settings dialog, on its own machine. */
  openSettings: () => void;
  start: () => void;
  stop: () => void;
  restart: () => void;
  /** Forks it on its own machine, starts the fork there and opens it. */
  fork: (environmentType: "local" | "containerized") => void;
  /** Deletes it on its own machine; the row asks for confirmation first. */
  remove: () => void;
}

/**
 * A write to another machine failed, or its answer was lost and it may have
 * run. A typed incompatibility error leads to that machine's update.
 */
export function reportFederatedActionError(
  label: string,
  machine: Pick<MachineView, "name" | "backendId" | "release">,
  error: unknown,
): void {
  const machineName = machine.name;
  const notice = incompatibilityNotice(error, updatableMachine(machine));
  if (error instanceof OutcomeUnknownError) {
    toast.warning(`${label}: outcome unknown on ${machineName}`, {
      description: error.message,
    });
  } else if (notice) {
    toast.error(`${label} failed on ${machineName}`, {
      description: notice.text,
      ...(notice.update ? { action: notice.update } : {}),
    });
  } else {
    toast.error(`${label} failed on ${machineName}`, {
      description: error instanceof Error ? error.message : String(error),
    });
  }
}

const POWER_ACTIONS = {
  start: { label: "Start", run: startFederatedEnvironment },
  stop: { label: "Stop", run: stopFederatedEnvironment },
  restart: { label: "Restart", run: restartFederatedEnvironment },
} as const;

/**
 * Start, stop or restart another machine's environment: the row's menu items
 * and the ⌘K palette both run this. It claims the environment for this
 * client while it runs (a second request is ignored, never queued), sends
 * once to the captured reference, and reports a failure or a lost answer
 * (`OutcomeUnknownError`) on the owning machine's name without resending.
 */
export async function runFederatedEnvironmentPower(
  portal: PortalStore,
  machine: Pick<MachineView, "name" | "backendId" | "release">,
  environment: Pick<FederatedEnvironment, "key" | "ref">,
  action: keyof typeof POWER_ACTIONS,
): Promise<void> {
  const { label, run } = POWER_ACTIONS[action];
  const ref = environment.ref;
  if (!claimSidebarAction(environment.key)) return;
  try {
    const scope =
      action === "restart"
        ? getWindowScope()
            .nodeScopes.get()
            .find((node) => node.nodeId === ref.backendId && !node.disposed)
        : undefined;
    if (scope) {
      await scope
        .store(nativeAgentProjectionStore)
        .getState()
        .withBackendRestart(ref.environmentId, () => run(portal, ref));
    } else {
      await run(portal, ref);
    }
  } catch (error) {
    reportFederatedActionError(label, machine, error);
  } finally {
    releaseSidebarAction(environment.key);
  }
}

/**
 * Actions on one environment of a (possibly other) machine. Every action
 * carries the row's captured reference, so a confirmation always names — and
 * reaches — the machine it was opened for.
 */
export function useFederatedEnvironmentActions(
  machine: MachineView,
  environment: FederatedEnvironment,
): FederatedEnvironmentActions {
  const { portal } = useFederationScope();
  const selectProjectAndEnvironment = useUIStore((state) => state.selectProjectAndEnvironment);
  const busy = useSidebarActionStore((state) => state.pending.has(environment.key));

  const openEnvironment = (workTarget?: WorkspaceWorkTarget) => {
    // The phone drawer closes even when this is the environment already shown.
    noteDrawerNavigation();
    if (machine.bound) {
      selectProjectAndEnvironment(environment.projectId, environment.ref.environmentId);
      if (workTarget) openCoordinatorWorkTarget(workTarget);
      return;
    }
    openMachineWorkspace({
      connectionId: machine.connectionId,
      projectId: environment.projectId,
      environmentId: environment.ref.environmentId,
      title: environment.name,
      workTarget,
    });
  };

  const attempt = async (label: string, action: () => Promise<void>) => {
    try {
      await action();
    } catch (error) {
      reportFederatedActionError(label, machine, error);
    }
  };

  const run = async (label: string, action: () => Promise<void>) => {
    if (!claimSidebarAction(environment.key)) return;
    try {
      await attempt(label, action);
    } finally {
      releaseSidebarAction(environment.key);
    }
  };

  const copyLink = () => {
    // A machine-qualified link: machine identity plus resource, never a
    // route, forwarded port or credential.
    const url = new URL(window.location.href);
    url.search = "";
    url.hash = "";
    url.searchParams.set(FEDERATED_LINK_PARAM, encodeResourceLink(environment.ref));
    const text = url.toString();
    const write =
      window.orkestrator?.clipboard?.writeText(text) ?? navigator.clipboard?.writeText(text);
    void Promise.resolve(write).then(
      () =>
        toast.success("Copied link", {
          description: `${environment.name} on ${machine.name}`,
        }),
      () => toast.error("Could not copy the link"),
    );
  };

  return {
    busy,
    writable: isMachineWritable(machine),
    open: () => openEnvironment(),
    openUnread: (opening) =>
      openEnvironment({
        ...opening,
        projectId: environment.projectId,
        environmentId: environment.ref.environmentId,
      }),
    markRead: () => {
      const { backendId, environmentId } = environment.ref;
      markUnreadWorkRead(
        environmentId,
        environment.lastActivityAt ?? null,
        routedUnreadOwner(portal, backendId),
      );
    },
    openTab: (tabId, interactionId) =>
      openEnvironment({
        type: "worker-tab",
        projectId: environment.projectId,
        environmentId: environment.ref.environmentId,
        tabId,
        interactionId,
      }),
    copyLink,
    start: () => void runFederatedEnvironmentPower(portal, machine, environment, "start"),
    stop: () => void runFederatedEnvironmentPower(portal, machine, environment, "stop"),
    openSettings: () =>
      openMachineWorkspace({
        connectionId: machine.connectionId,
        projectId: environment.projectId,
        environmentId: environment.ref.environmentId,
        dialog: "environment-settings",
        title: environment.name,
      }),
    restart: () => void runFederatedEnvironmentPower(portal, machine, environment, "restart"),
    fork: (environmentType) => {
      const ref = environment.ref;
      void run("Fork", async () => {
        const fork = await forkFederatedEnvironment(portal, ref, environmentType);
        toast.success(
          environmentType === "local" ? "Local environment forked" : "Container environment forked",
          { description: `On ${machine.name}` },
        );
        openMachineWorkspace({
          connectionId: machine.connectionId,
          projectId: fork.projectId,
          environmentId: fork.environmentId,
          title: fork.name,
        });
      });
    },
    remove: () => {
      // For the reference this row was drawn for, whatever is focused now.
      void run("Delete", async () => {
        const remote = await import("./delete-federated-environment");
        await remote.deleteEnvironmentRows(portal, machine, [environment])[0];
      });
    },
  };
}

/**
 * "New environment" inside a project instance: the window's New Environment
 * dialog, aimed at the project's own machine, so its defaults, agent settings
 * and start are that machine's. The window stays where it is until the
 * environment exists.
 */
export function newFederatedEnvironment(machine: MachineView, project: FederatedProject): void {
  openMachineWorkspace({
    connectionId: machine.connectionId,
    projectId: project.ref.projectId,
    createEnvironment: true,
    title: project.name,
  });
}

import type { ComponentType } from "react";
import { approvalRequestsUnavailable } from "@/lib/portal/approval-requests-unavailable";

// Loaders only the window's own shell uses. A node's workspace imports
// `lazy-view-loaders`, so a window-level view named there would count as workspace code.

// Window-level observers that first paint does not wait for. Each reads its state
// again when it mounts, and until then the alerts pane reads as still loading.
export async function loadAlertObserver() {
  return { default: (await import("@/components/layout/window-observers")).AlertObserver };
}

export async function loadContainerHostReachabilityNotice() {
  return {
    default: (await import("@/components/layout/window-observers")).ContainerHostReachabilityNotice,
  };
}

// Its store runs an opened artifact, so one opened before this mounts shows once it has.
export async function loadArtifactLiveHost() {
  return { default: (await import("@/components/layout/window-observers")).LazyArtifactLiveHost };
}

export async function loadHostUpdateBanner() {
  return { default: (await import("@/components/layout/window-observers")).HostUpdateBanner };
}

export async function loadAgentMailFullNotice() {
  return { default: (await import("@/components/layout/window-observers")).AgentMailFullNotice };
}

// Checks the versions when it mounts and on every reconnect; it renders nothing itself.
export async function loadBackendVersionReminder() {
  return {
    default: (await import("@/components/layout/window-observers")).BackendVersionReminder,
  };
}

/**
 * Both dialogs read what is pending when they mount, so a request made earlier
 * still shows. If their code cannot load, a toast says so and the rest of the
 * app stays usable: nothing is approved without an answer.
 */
export async function loadApprovalDialogs(
  load = () => import("@/components/federation/ApprovalDialogs"),
): Promise<{ default: ComponentType }> {
  try {
    return { default: (await load()).ApprovalDialogs };
  } catch {
    approvalRequestsUnavailable();
    return { default: () => null };
  }
}

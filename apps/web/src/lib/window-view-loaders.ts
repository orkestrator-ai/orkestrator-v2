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

// A switch made before this mounts is listed under that provider's accounts in Settings.
export async function loadCoordinatorAccountSwitchNotices() {
  return {
    default: (await import("@/components/layout/window-observers")).CoordinatorAccountSwitchNotices,
  };
}

// Reads the open prompts when it mounts, so one raised earlier still shows.
export async function loadNodeSshPromptDialog() {
  return { default: (await import("@/components/layout/window-observers")).NodeSshPromptDialog };
}

/**
 * An approval dialog reads what is pending when it mounts, so a request made
 * earlier still shows. If its code cannot load, a toast says so and the rest of
 * the app stays usable: nothing is approved without an answer.
 */
async function approvalDialog(
  load: () => Promise<ComponentType>,
): Promise<{ default: ComponentType }> {
  try {
    return { default: await load() };
  } catch {
    approvalRequestsUnavailable();
    return { default: () => null };
  }
}

// The two load from different chunks, so that one failing leaves the other working:
// a remote shell nobody can answer is denied when it expires.
export function loadNodeActionRequestsDialog(
  load = () => import("@/components/federation/NodeActionRequestsDialog"),
) {
  return approvalDialog(async () => (await load()).NodeActionRequestsDialog);
}

export function loadRemoteShellApprovalDialog(
  load = () => import("@/components/layout/window-observers"),
) {
  return approvalDialog(async () => (await load()).RemoteShellApprovalDialog);
}

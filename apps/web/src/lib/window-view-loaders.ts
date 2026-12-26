import type { ComponentType } from "react";
import { approvalRequestsUnavailable } from "@/lib/portal/approval-requests-unavailable";

// Loaders only the window's own shell uses. A node's workspace imports
// `lazy-view-loaders`, so a window-level view named there would count as workspace code.

// Window-level observers that first paint does not wait for. Each reads its state
// again when it mounts, and until then the alerts pane reads as still loading.
export async function loadAlertObserver() {
  return { default: (await import("@/components/layout/AlertObserver")).AlertObserver };
}

export async function loadContainerHostReachabilityNotice() {
  return {
    default: (await import("@/components/docker/ContainerHostReachabilityNotice"))
      .ContainerHostReachabilityNotice,
  };
}

export async function loadHostUpdateBanner() {
  return { default: (await import("@/components/HostUpdateBanner")).HostUpdateBanner };
}

// Checks the versions when it mounts and on every reconnect; it renders nothing itself.
export async function loadBackendVersionReminder() {
  return {
    default: (await import("@/components/BackendVersionReminder")).BackendVersionReminder,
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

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

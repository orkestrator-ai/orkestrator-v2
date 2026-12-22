// Keep the import promises explicit so failure tests can reject the same loaders
// React.lazy uses, without substituting a second lazy component.
export async function loadTerminalPortalHost() {
  return { default: (await import("@/components/terminal/TerminalPortalHost")).TerminalPortalHost };
}

export async function loadPullRequestView() {
  return { default: (await import("@/components/pull-requests/PullRequestView")).PullRequestView };
}

export async function loadPullRequestList() {
  return { default: (await import("@/components/pull-requests/PullRequestList")).PullRequestList };
}

// The tab-action recovery observer and the actions it reads are not on first paint.
export async function loadTabActionRecoveryObserver() {
  return {
    default: (await import("@/components/terminal/TabActionRecoveryObserver"))
      .TabActionRecoveryObserver,
  };
}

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

let loaded: Promise<typeof import("@/lib/open-environment-seed")> | undefined;

/** Let hydration register the seed read before a mounting terminal tries to take it. */
export function loadOpenEnvironmentSeed() {
  return (loaded ??= import("@/lib/open-environment-seed"));
}

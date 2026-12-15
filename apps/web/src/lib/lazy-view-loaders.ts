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

let loaded: Promise<typeof import("@/lib/open-environment-seed")> | undefined;

/** Let hydration register the seed read before a mounting terminal tries to take it. */
export function loadOpenEnvironmentSeed() {
  return (loaded ??= import("@/lib/open-environment-seed"));
}

import {
  failureSource,
  newestFailuresFirst,
  type UnreadFailure,
} from "@orkestrator/protocol/attention-list";
import { recordUnreadFailures } from "@orkestrator/protocol/node-summaries";
import { isInterruption } from "@orkestrator/protocol/failure-reasons";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { useStore } from "zustand";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { agentTabName, agentTabStores, type AgentTabStores } from "@/lib/agent-tab-name";
import { failureDescription, unreadFailureWords, unreadWords } from "@/lib/attention-words";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { onScreenTabIds } from "@/lib/unread-acknowledgement";
import { failureShown, noteFailureShown } from "@/stores/shownFailureStore";
import { getAllLeaves } from "@/stores/paneLayoutStore";
import type { Environment } from "@/types";
import { UnreadBellIcon } from "./UnreadBellIcon";
import { environmentDisplayName } from "./environment-row-model";

/**
 * Keyed by environment, so a repeated activation replaces rather than stacks
 * the toast; the shared Toaster dismisses it on click or after the default
 * duration.
 */
function showToast(environment: Environment, title: string, description: ReactNode): void {
  const label = environmentDisplayName(environment.name, environment.projectHome === true);
  toast(title, {
    id: `environment-unread:${environment.id}`,
    description:
      typeof description === "string" ? (
        `${label}: ${description}`
      ) : (
        <>
          {label}: {description}
        </>
      ),
    icon: <UnreadBellIcon aria-hidden="true" className="size-4" />,
    position: "top-right",
  });
}

const ref = (scope: NodeScope, environment: Environment) => ({
  backendId: scope.nodeId,
  environmentId: environment.id,
});

/**
 * What a failure did and where to look. It is drawn from the stores rather
 * than written once: a tab takes its conversation's title only when that has
 * loaded, which on a first visit is after this message appears, and there is
 * nothing to open once the failure's own tab or build is in view.
 */
function FailureDescription({
  environmentId,
  failure,
  stores,
}: {
  environmentId: string;
  failure: UnreadFailure | undefined;
  stores: AgentTabStores;
}) {
  const mobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const layout = useStore(stores.layouts, (state) => state.environments.get(environmentId));
  const source = failure ? failureSource(failure) : "unknown";
  const tabId = source === "agent" ? failure?.tabId : undefined;
  const sessions = useStore(stores.sessions, (state) => state.sessions);
  const projections = useStore(stores.projections, (state) => state.projections);
  const name = tabId ? agentTabName(layout, { sessions }, { projections }, tabId) : null;
  const shown = layout ? onScreenTabIds(layout, mobile) : new Set<string>();
  const inView = tabId
    ? shown.has(tabId)
    : source === "build-pipeline" &&
      layout !== undefined &&
      getAllLeaves(layout.root).some(({ tabs }) =>
        tabs.some((tab) => tab.type === "claude-build" && shown.has(tab.id)),
      );
  return <>{failureDescription(failure, { tabName: name, inView })}</>;
}

/**
 * Tells the user what lit an environment's bell as they open it. A failure
 * names the tab it happened in as the tab strip does, and is told once: it
 * stays unread until its tab is seen, which must not repeat the message at
 * every visit.
 */
export function showEnvironmentUnreadToast(environment: Environment, scope: NodeScope): void {
  if (environment.unreadReason !== "agent_failed") {
    const words = unreadWords(environment.unreadReason);
    showToast(environment, words.title, words.description);
    return;
  }
  // The failure the environment's row tells of, so the two never disagree.
  const [failure] = newestFailuresFirst(
    recordUnreadFailures(environment as unknown as Record<string, unknown>),
  );
  const at = failure?.at ?? environment.lastActivityAt;
  if (at) {
    if (failureShown(ref(scope, environment), at)) return;
    noteFailureShown(ref(scope, environment), at);
  }
  showToast(
    environment,
    unreadFailureWords(failure),
    <FailureDescription
      environmentId={environment.id}
      failure={failure}
      stores={agentTabStores(scope)}
    />,
  );
}

/**
 * Says that the tabs `failures` happened in were closed, so there is no error
 * to open. `newestAt` is the environment's newest failure: the message on
 * opening it must not replace this one.
 */
export function showFailedTabClosedToast(
  environment: Environment,
  failures: readonly UnreadFailure[],
  newestAt: string | undefined,
  scope: NodeScope,
): void {
  const [newest] = newestFailuresFirst(failures);
  const at = newestAt ?? environment.lastActivityAt;
  if (at) noteFailureShown(ref(scope, environment), at);
  showToast(environment, unreadFailureWords(newest), closedTabsWords(failures));
}

/** Work a planned stop cut off did not fail, so its tab is not said to have. */
function closedTabsWords(failures: readonly UnreadFailure[]): string {
  const interrupted = failures.filter(({ reason }) => isInterruption(reason)).length;
  if (failures.length > 1) {
    if (interrupted === 0) return "The tabs that failed were closed.";
    return interrupted === failures.length
      ? "The tabs whose work was cut off were closed."
      : "The tabs where work failed or was cut off were closed.";
  }
  return interrupted
    ? "The tab whose work was cut off was closed."
    : "The tab that failed was closed.";
}

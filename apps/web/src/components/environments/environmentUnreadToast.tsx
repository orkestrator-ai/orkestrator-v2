import {
  failureSource,
  newestFailuresFirst,
  type UnreadFailure,
} from "@orkestrator/protocol/attention-list";
import { recordUnreadFailures } from "@orkestrator/protocol/node-summaries";
import { toast } from "sonner";
import { agentTabName } from "@/lib/agent-tab-name";
import { unreadFailureWords, unreadWords } from "@/lib/attention-words";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { failureShown, noteFailureShown } from "@/stores/shownFailureStore";
import type { Environment } from "@/types";
import { UnreadBellIcon } from "./UnreadBellIcon";
import { environmentDisplayName } from "./environment-row-model";

/**
 * Keyed by environment, so a repeated activation replaces rather than stacks
 * the toast; the shared Toaster dismisses it on click or after the default
 * duration.
 */
function showToast(environment: Environment, title: string, description: string): void {
  const label = environmentDisplayName(environment.name, environment.projectHome === true);
  toast(title, {
    id: `environment-unread:${environment.id}`,
    description: `${label}: ${description}`,
    icon: <UnreadBellIcon aria-hidden="true" className="size-4" />,
    position: "top-right",
  });
}

const ref = (scope: NodeScope, environment: Environment) => ({
  backendId: scope.nodeId,
  environmentId: environment.id,
});

/**
 * Tells the user what lit an environment's bell as they open it. A failure
 * names the tab it happened in, and is told once: it stays unread until its
 * tab is seen, which must not repeat the message at every visit.
 */
export function showEnvironmentUnreadToast(environment: Environment, scope: NodeScope): void {
  if (environment.unreadReason !== "agent_failed") {
    const words = unreadWords(environment.unreadReason);
    showToast(environment, words.title, words.description);
    return;
  }
  const [failure] = newestFailuresFirst([
    ...recordUnreadFailures(environment as unknown as Record<string, unknown>),
    // A review's own session has no tab, so only its time is told: an older
    // failed tab must not be named for it.
    ...(environment.unreadSessionEntries ?? [])
      .filter(({ reason }) => reason === "agent_failed")
      .map(({ activityAt }): UnreadFailure => ({ at: activityAt })),
  ]);
  const at = failure?.at ?? environment.lastActivityAt;
  if (at) {
    if (failureShown(ref(scope, environment), at)) return;
    noteFailureShown(ref(scope, environment), at);
  }
  const words = unreadWords("agent_failed", failure);
  const tab =
    failure && failureSource(failure) === "agent" && failure.tabId
      ? agentTabName(scope, environment.id, failure.tabId)
      : null;
  showToast(
    environment,
    words.title,
    tab ? `“${tab}” stopped on an error. Open that tab to see it.` : words.description,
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
  showToast(
    environment,
    unreadFailureWords(newest),
    failures.length > 1 ? "The tabs that failed were closed." : "The tab that failed was closed.",
  );
}

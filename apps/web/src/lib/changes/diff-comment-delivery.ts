import { AGENT_PLATFORM_LABELS, type AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  diffCommentsStore,
  environmentDiffComments,
  diffCommentFreshness,
  isDiffCommentSelected,
  type DiffCommentSettlement,
  type DiffComment,
} from "@/stores/diffCommentsStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { readLiveCommentContent } from "./diff-comment-freshness";
import { getNativeAgentData, type TabInfo } from "@/types/paneLayout";
import { buildDiffCommentRequest, diffCommentRequestId } from "./diff-comment-request";

/**
 * Sends the selected diff comments of one environment to one of its agent
 * tabs as a single prompt.
 *
 * The prompt goes into the tab's backend-owned prompt queue, the same queue
 * a composer send while the agent is busy uses: the backend sends it when the
 * session is free, whether or not the tab, or the environment, is on screen.
 *
 * The owning backend checks freshness and destination and commits a
 * receipt with the queued message. A lost reply is reconciled by read.
 */

export interface DiffCommentDestination {
  tabId: string;
  platform: AgentPlatform;
  sessionId: string;
  label: string;
}

/** Agent chat tabs of an environment that can take a queued prompt, in tab order. */
export function diffCommentDestinations(tabs: readonly TabInfo[]): DiffCommentDestination[] {
  const destinations: DiffCommentDestination[] = [];
  const totals = new Map<string, number>();
  for (const tab of tabs) {
    if (tab.isReviewTab) continue;
    const data = getNativeAgentData(tab);
    if (!data?.platform || !data.sessionId) continue;
    const { platform, sessionId } = data;
    const label = tab.displayTitle?.trim() || AGENT_PLATFORM_LABELS[platform];
    totals.set(label, (totals.get(label) ?? 0) + 1);
    destinations.push({ tabId: tab.id, platform, sessionId, label });
  }
  // Name repeats by position so two "Claude Code" tabs can be told apart.
  const positions = new Map<string, number>();
  return destinations.map((destination) => {
    if ((totals.get(destination.label) ?? 0) <= 1) return destination;
    const position = (positions.get(destination.label) ?? 0) + 1;
    positions.set(destination.label, position);
    return { ...destination, label: `${destination.label} ${position}` };
  });
}

/** The remembered tab when it still exists, else the first agent tab. */
export function defaultDiffCommentDestination(
  destinations: readonly DiffCommentDestination[],
  rememberedTabId: string | null,
): DiffCommentDestination | null {
  return (
    destinations.find((destination) => destination.tabId === rememberedTabId) ??
    destinations[0] ??
    null
  );
}

async function freshRequest(
  scope: NodeScope,
  environmentId: string,
  selected: readonly DiffComment[],
): Promise<string> {
  const liveContent = await readLiveCommentContent(
    scope,
    environmentId,
    selected.map(({ anchor }) => anchor),
  );
  return buildDiffCommentRequest(
    selected.map((comment) => ({
      comment,
      freshness: diffCommentFreshness({ liveContent }, comment),
    })),
  );
}

/** The request text for the selected snapshot, with freshly checked anchors. */
export async function selectedDiffCommentRequest(
  scope: NodeScope,
  environmentId: string,
): Promise<string | null> {
  const environment = environmentDiffComments(
    scope.store(diffCommentsStore).getState(),
    environmentId,
  );
  const selected = environment.comments.filter(isDiffCommentSelected);
  return selected.length ? freshRequest(scope, environmentId, selected) : null;
}

export type DiffCommentDeliveryResult =
  | ({ kind: "sent" } & DiffCommentSettlement)
  | { kind: "busy" }
  | { kind: "empty" }
  | { kind: "too-long" }
  | { kind: "failed"; message: string };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function sendDiffComments(
  scope: NodeScope,
  environmentId: string,
  destination: DiffCommentDestination,
): Promise<DiffCommentDeliveryResult> {
  // Held before the await: the scope may be disposed by the time it answers.
  const store = scope.store(diffCommentsStore);
  const environment = environmentDiffComments(store.getState(), environmentId);
  if (environment.sending) return { kind: "busy" };
  // The snapshot: exactly these comments at exactly these revisions.
  const selected = environment.comments.filter(isDiffCommentSelected);
  if (selected.length === 0) return { kind: "empty" };
  const items = selected.map((comment) => ({ id: comment.id, revision: comment.revision }));
  const requestId = diffCommentRequestId(
    environmentId,
    destination.tabId,
    items,
    destination.sessionId,
  );
  if (!store.getState().beginSend(environmentId, { requestId, tabId: destination.tabId, items })) {
    return { kind: "busy" };
  }
  try {
    const receipt = await store
      .getState()
      .review(environmentId)
      .send(
        {
          requestId,
          tabId: destination.tabId,
          platform: destination.platform,
          sessionId: destination.sessionId,
          items,
        },
        () => {
          const current = diffCommentDestinations(
            scope.store(paneLayoutStore).getState().getAllTabs(environmentId),
          ).find((candidate) => candidate.tabId === destination.tabId);
          if (
            !current ||
            current.platform !== destination.platform ||
            current.sessionId !== destination.sessionId
          ) {
            throw new Error(
              "The destination conversation changed. Choose a started agent chat and try again.",
            );
          }
        },
        // Sent only if the owning node still holds the text the user chose.
        new Map(selected.map((comment) => [comment.id, comment.body])),
      );
    if (receipt?.requestId !== requestId || receipt.state !== "succeeded") {
      if (receipt?.state === "running") return { kind: "busy" };
      if (receipt?.error === "Send fewer comments at a time.") {
        store.getState().failSend(environmentId, requestId, receipt.error);
        return { kind: "too-long" };
      }
      throw new Error(
        receipt?.error ?? "Delivery is unconfirmed. Refresh the review before retrying.",
      );
    }
  } catch (error) {
    const message = errorMessage(error);
    store.getState().failSend(environmentId, requestId, message);
    return { kind: "failed", message };
  }
  const kept = environmentDiffComments(store.getState(), environmentId).comments.filter((c) =>
    items.some((i) => i.id === c.id && (i.revision !== c.revision || c.editDraft !== undefined)),
  ).length;
  store.getState().completeSend(environmentId, requestId);
  return { kind: "sent", sent: items.length, kept };
}

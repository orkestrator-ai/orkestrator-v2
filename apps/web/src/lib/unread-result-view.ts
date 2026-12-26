import { isFinishedAttentionReason } from "@orkestrator/protocol/environment-attention";
import { useEffect } from "react";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { createSignal, type WritableSignal } from "@/lib/node-scope/signal";
import { createSessionKey } from "@/lib/utils";
import { buildPipelineFinishedAt, type BuildPipeline } from "@/stores/buildPipelineStore";
import type { Environment } from "@/types";
import type { TabInfo } from "@/types/paneLayout";

export interface UnreadResultRead {
  activityAt: string;
  sessionId: string;
}

const views = new WeakMap<NodeScope, WritableSignal<ReadonlyMap<string, UnreadResultRead>>>();

export function isUnreadFinishReason(reason: unknown): boolean {
  return isFinishedAttentionReason(reason);
}

/** An unread agent result whose tab is in the restored layout. */
export interface UnreadResultTab {
  readonly tabId: string;
  readonly sessionKey: string;
  /** When it arrived; `undefined` when the payload names only the session. */
  readonly activityAt: string | undefined;
  /** Changes when a newer result arrives in the same session. */
  readonly token: string;
}

/** The newest matching unread session that still has a tab in the restored layout. */
export function finishedUnreadTab(
  environment: Environment,
  tabs: readonly { id: string }[],
): UnreadResultTab | undefined {
  if (!environment.hasUnreadWork || !isUnreadFinishReason(environment.unreadReason)) return;
  const entries = environment.unreadSessionEntries;
  const keys = entries?.length
    ? entries
        .filter((entry) => entry.reason === environment.unreadReason)
        .map((entry) => entry.sessionKey)
    : environment.unreadSessionKeys;
  if (!keys?.length) return;
  const tabIds = new Map(tabs.map(({ id }) => [createSessionKey(environment.id, id), id]));
  for (let i = keys.length - 1; i >= 0; i--) {
    const sessionKey = keys[i]!;
    const tabId = tabIds.get(sessionKey);
    if (!tabId) continue;
    return {
      tabId,
      sessionKey,
      activityAt: entries?.find((entry) => entry.sessionKey === sessionKey)?.activityAt,
      token: `${sessionKey}@${unreadResultActivityAt(environment, sessionKey) ?? ""}`,
    };
  }
}

/**
 * A result's time for ordering. An older backend names only the session; the
 * environment's own `lastActivityAt` cannot stand in, because a finished build
 * moves it on too, so an unknown time counts as the oldest.
 */
export function unreadResultTime(result: UnreadResultTab): number {
  const at = Date.parse(result.activityAt ?? "");
  return Number.isFinite(at) ? at : 0;
}

type NotesTab = Pick<TabInfo, "id" | "type" | "keyInformationTabData">;

function notesTabData(tab: NotesTab) {
  const data = tab.type === "key-information" ? tab.keyInformationTabData : undefined;
  return data?.view === "notes" ? data : undefined;
}

/**
 * When a completed build finished: the time its node recorded, or for a build
 * finished under a version that recorded none, the end of its last stage.
 * Ticket comments do not count, since they can be posted or retried much later.
 */
function buildFinishTime(pipeline: BuildPipeline): number {
  const recorded = Date.parse(buildPipelineFinishedAt(pipeline) ?? "");
  if (Number.isFinite(recorded)) return recorded;
  return Math.max(
    ...pipeline.sessions
      .map((session) => Date.parse(session.completedAt ?? ""))
      .filter(Number.isFinite),
  );
}

export interface BuildNotesTab {
  readonly tabId: string;
  /** Names one completion of one build. */
  readonly completion: string;
}

/**
 * The open Notes tab of the last build that finished after `result`, if any:
 * the build is then the newer result.
 */
export function newerBuildNotesTab(
  environmentId: string,
  result: UnreadResultTab,
  tabs: readonly NotesTab[],
  pipelines: ReadonlyMap<string, BuildPipeline>,
): BuildNotesTab | undefined {
  let newestAt = unreadResultTime(result);
  let newest: BuildNotesTab | undefined;
  for (const tab of tabs) {
    const pipeline = pipelines.get(notesTabData(tab)?.pipelineId ?? "");
    if (pipeline?.phase !== "complete" || pipeline.environmentId !== environmentId) continue;
    const finishedAt = buildFinishTime(pipeline);
    if (finishedAt > newestAt) {
      newestAt = finishedAt;
      newest = {
        tabId: tab.id,
        completion: `${pipeline.id}@${pipeline.completionRevision ?? finishedAt}`,
      };
    }
  }
  return newest;
}

/**
 * Builds with an open Notes tab whose record is not held here, is older than
 * the completion that published the tab, or lacks its finish time, as just after
 * a reload, a reconnect or a control action.
 */
export function notesPipelinesToRead(
  tabs: readonly NotesTab[],
  pipelines: ReadonlyMap<string, BuildPipeline>,
): string[] {
  const ids = new Set<string>();
  for (const tab of tabs) {
    const data = notesTabData(tab);
    if (!data) continue;
    const held = pipelines.get(data.pipelineId);
    if (
      !held ||
      held.backendRevision < (data.completionRevision ?? 0) ||
      (held.phase === "complete" && buildPipelineFinishedAt(held) === undefined)
    ) {
      ids.add(data.pipelineId);
    }
  }
  return Array.from(ids);
}

export function renderedUnreadResults(scope: NodeScope) {
  let signal = views.get(scope);
  if (!signal) {
    signal = createSignal<ReadonlyMap<string, UnreadResultRead>>(new Map());
    views.set(scope, signal);
  }
  return signal;
}

export function unreadResultActivityAt(
  environment:
    Pick<Environment, "unreadSessionEntries" | "unreadSessionKeys" | "lastActivityAt"> | undefined,
  sessionKey: string,
): string | undefined {
  const entry = environment?.unreadSessionEntries?.find((item) => item.sessionKey === sessionKey);
  if (entry) return entry.activityAt;
  if (environment?.unreadSessionKeys?.includes(sessionKey)) {
    return environment.lastActivityAt ?? new Date(0).toISOString();
  }
  return undefined;
}

/** Report only a committed view of the matching conversation. */
export function useRenderedUnreadResult(sessionKey: string, read: UnreadResultRead | undefined) {
  const scope = useNodeScope();
  useEffect(() => {
    if (!read) return;
    const views = renderedUnreadResults(scope);
    views.set(new Map(views.get()).set(sessionKey, read));
    return () => {
      const current = views.get();
      if (current.get(sessionKey) !== read) return;
      const next = new Map(current);
      next.delete(sessionKey);
      views.set(next);
    };
  }, [scope, sessionKey, read]);
}

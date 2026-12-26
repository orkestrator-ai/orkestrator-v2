import { isFinishedAttentionReason } from "@orkestrator/protocol/environment-attention";
import { useEffect } from "react";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { useNodeScope } from "@/lib/node-scope/providers";
import { createSignal, type WritableSignal } from "@/lib/node-scope/signal";
import { createSessionKey } from "@/lib/utils";
import type { BuildPipeline } from "@/stores/buildPipelineStore";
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

/** The newest matching unread session that still has a tab in the restored layout. */
export function finishedUnreadTabId(
  environment: Environment,
  tabs: readonly { id: string }[],
): string | undefined {
  if (!environment.hasUnreadWork || !isUnreadFinishReason(environment.unreadReason)) return;
  const keys = environment.unreadSessionEntries?.length
    ? environment.unreadSessionEntries
        .filter((entry) => entry.reason === environment.unreadReason)
        .map((entry) => entry.sessionKey)
    : environment.unreadSessionKeys;
  if (!keys?.length) return;
  const tabIds = new Map(tabs.map(({ id }) => [createSessionKey(environment.id, id), id]));
  for (let i = keys.length - 1; i >= 0; i--) {
    const tabId = tabIds.get(keys[i]!);
    if (tabId) return tabId;
  }
}

type NotesTab = Pick<TabInfo, "id" | "type" | "keyInformationTabData">;

function notesTabData(tab: NotesTab) {
  const data = tab.type === "key-information" ? tab.keyInformationTabData : undefined;
  return data?.view === "notes" ? data : undefined;
}

/**
 * When a completed build finished. Its record has no finish time, so this is
 * the latest time it does carry: the end of its last stage, or its Kanban
 * ticket's update, which follows the completion at once. (A Linear or GitHub
 * comment may be posted long afterwards, so those do not count.)
 */
function buildFinishedAt(pipeline: BuildPipeline): number {
  const times = pipeline.sessions.map((session) => session.completedAt);
  if (pipeline.source?.type === "kanban") times.push(pipeline.completionCommentPostedAt);
  return Math.max(...times.map((at) => Date.parse(at ?? "")).filter(Number.isFinite));
}

/**
 * The open Notes tab of the last build that finished after `resultTabId`'s
 * unread result, if any: the build is then the newer result.
 */
export function newerBuildNotesTabId(
  environment: Environment,
  resultTabId: string,
  tabs: readonly NotesTab[],
  pipelines: ReadonlyMap<string, BuildPipeline>,
): string | undefined {
  const resultAt = unreadResultActivityAt(
    environment,
    createSessionKey(environment.id, resultTabId),
  );
  let newestAt = Date.parse(resultAt ?? "");
  let newest: string | undefined;
  for (const tab of tabs) {
    const pipeline = pipelines.get(notesTabData(tab)?.pipelineId ?? "");
    if (pipeline?.phase !== "complete" || pipeline.environmentId !== environment.id) continue;
    const finishedAt = buildFinishedAt(pipeline);
    if (finishedAt > newestAt) {
      newestAt = finishedAt;
      newest = tab.id;
    }
  }
  return newest;
}

/**
 * Builds with an open Notes tab whose record is not held here, or is older than
 * the completion that published the tab, as just after a reload or a reconnect.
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
    if (!held || held.backendRevision < (data.completionRevision ?? 0)) ids.add(data.pipelineId);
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

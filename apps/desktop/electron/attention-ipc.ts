/**
 * The channels between each window and the app's one `AttentionBadge`: named,
 * called and handled here only, so the preload and the main process agree and
 * a test can join the two without the rest of the app.
 */
import type { AttentionBadge, AttentionDecision, AttentionReport } from "./attention-badge.js";
import type { IpcRendererLike } from "./preload-api.js";

export const ATTENTION_CHANNELS = {
  report: "orkestrator:window:report-attention",
  claim: "orkestrator:window:claim-notification",
  share: "orkestrator:window:share-attention-decisions",
  /** Main to window: what the user settled in the other windows. */
  decisions: "orkestrator:window:attention-decisions",
} as const;

/** The badge's preload API, part of `window.orkestrator.window`. */
export function createAttentionApi(ipcRenderer: Pick<IpcRendererLike, "invoke" | "on">) {
  const listeners = new Set<(decisions: AttentionDecision[]) => void>();
  let latest: AttentionDecision[] = [];
  ipcRenderer.on(ATTENTION_CHANNELS.decisions, (_event, decisions: AttentionDecision[]) => {
    latest = decisions;
    for (const listener of listeners) listener(decisions);
  });
  return {
    /** What needs the user as this window sees it; the app icon counts every window's once. */
    reportAttention: (report: AttentionReport) =>
      ipcRenderer.invoke<void>(ATTENTION_CHANNELS.report, report),
    /** Whether this window is the one to show an attention event's notification. */
    claimNotification: (attentionId: string, environment: string) =>
      ipcRenderer.invoke<boolean>(ATTENTION_CHANNELS.claim, attentionId, environment),
    /** Every alert the user has settled here that is still raised. */
    shareAttentionDecisions: (decisions: AttentionDecision[]) =>
      ipcRenderer.invoke<void>(ATTENTION_CHANNELS.share, decisions),
    /** The other windows' settled alerts: the current ones at once, then each change. */
    onAttentionDecisions(listener: (decisions: AttentionDecision[]) => void): () => void {
      listeners.add(listener);
      listener(latest);
      return () => void listeners.delete(listener);
    },
  };
}

type Handle = (
  channel: string,
  handler: (event: { sender?: { id: number } }, ...args: unknown[]) => unknown,
) => void;

export function registerAttentionHandlers(
  handle: Handle,
  badge: Pick<AttentionBadge, "report" | "claim" | "share"> | undefined,
): void {
  handle(ATTENTION_CHANNELS.report, (event, report) => badge?.report(event, report));
  handle(
    ATTENTION_CHANNELS.claim,
    (_event, attentionId, environment) => badge?.claim(attentionId, environment) ?? true,
  );
  handle(ATTENTION_CHANNELS.share, (event, decisions) => badge?.share(event, decisions));
}

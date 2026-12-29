import { useCallback, useEffect, useRef } from "react";
import {
  COORDINATOR_WAKE_ATTENTION_EVENT,
  ENVIRONMENT_ATTENTION_EVENT,
  isCoordinatorWakeAttentionEvent,
  isEnvironmentAttentionEvent,
  isFinishedAttentionReason,
  isInputNeededAttentionReason,
  type EnvironmentAttentionEvent,
} from "@orkestrator/protocol/environment-attention";
import { normalizeNotificationSoundSettings } from "@orkestrator/protocol/notification-sounds";
import { isInterruption } from "@orkestrator/protocol/failure-reasons";
import { environmentKey, type BackendId } from "@orkestrator/protocol/federation";
import { BoundedKeySet } from "@/lib/bounded-hydration";
import { isWindowForeground } from "@/lib/window-foreground";
import { commandBackendClient } from "@/lib/backend/client";
import { takeInterruptionNotice } from "@/lib/interruption-notice";
import { listen, NATIVE_EVENT_STREAM_CONNECTED_EVENT, type UnlistenFn } from "@/lib/native/events";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { configStore, useConfigStore } from "@/stores/configStore";
import { appCommandScope } from "@/lib/node-scope-slots";
import {
  coordinatorConversationTab,
  useActiveCoordinatorConversationStore,
} from "@/stores/activeCoordinatorConversationStore";
import { uiStore } from "@/stores/uiStore";
import { selectionOnScope } from "@/stores/windowSelectionStore";
import type { WindowScope } from "@/lib/node-scope/window-scope";
import { shownEnvironmentOn } from "@/lib/federation/window-attention";
import { useRemoteWorkspaceStore } from "@/stores/remoteWorkspaceStore";
import { remoteAttentionTarget, useRemoteNodeAttention } from "./useRemoteNodeAttention";
import { useVisibleEnvironmentId } from "./useVisibleEnvironmentId";
import {
  playConfiguredNotificationSound,
  primeNotificationSounds,
  type NotificationSoundKind,
} from "@/lib/notification-sounds";
import {
  claimAttentionNotification,
  commandNodeKeyId,
  startAttentionReports,
} from "@/lib/window-attention-report";

/** Attention ids remembered so a re-delivered event never sounds twice. */
export const ATTENTION_DEDUPE_LIMIT = 256;
/** Events held until the settings that decide about them are read; the oldest go first. */
export const HELD_ATTENTION_LIMIT = 32;
/** Several environments finishing together are one cue. */
export const ATTENTION_COALESCE_MS = 500;

/**
 * This project (on `nodeId`) has its coordinator page on screen right now:
 * the window's selection is that project on that node, and the node's board
 * shows its coordinator.
 */
function coordinatorOnScreen(
  windowScope: WindowScope,
  nodeId: BackendId,
  projectId: string,
): boolean {
  if (typeof document !== "undefined" && document.visibilityState !== "visible") return false;
  const scope = windowScope.get(nodeId);
  if (!scope || selectionOnScope(scope)?.projectId !== projectId) return false;
  const { projectBoardTab } = scope.store(uiStore).getState();
  const conversation = useActiveCoordinatorConversationStore.getState().active;
  return coordinatorConversationTab(conversation, { nodeId, projectId }, projectBoardTab) !== null;
}

interface LastCue {
  at: number;
  kind: NotificationSoundKind | null;
  playback?: Promise<boolean>;
}

/**
 * Reserves the cue slot. A question is never swallowed by another kind of cue
 * that just played; every other cue coalesces with whatever came first.
 */
function claimCue(last: { current: LastCue }, kind: NotificationSoundKind): boolean {
  const now = Date.now();
  const coalesced =
    now - last.current.at < ATTENTION_COALESCE_MS &&
    (kind !== "agent-question" || last.current.kind === "agent-question");
  if (coalesced) return false;
  last.current = { at: now, kind };
  return true;
}

/** The user's settings are known, or could not be read and the defaults stand. */
function settingsKnown(): boolean {
  const { hasLoaded, error } = appCommandScope().store(configStore).getState();
  return hasLoaded || error !== null;
}

/** The window's sound settings: those of the node it is connected to. */
function soundSettings() {
  return normalizeNotificationSoundSettings(
    appCommandScope().store(configStore).getState().config.global.notificationSounds,
  );
}

type AttentionInput = Pick<
  EnvironmentAttentionEvent,
  | "attentionId"
  | "environmentId"
  | "projectId"
  | "reason"
  | "tabId"
  | "occurredAt"
  | "credentialRequest"
  | "failureReason"
>;

interface AttentionContext {
  windowScope: WindowScope;
  /** The environment of the event's own node that is on screen, focused or not. */
  visibleEnvironmentId: string | null;
  lastCue: { current: LastCue };
  /** The node, when it is not this window's own. */
  nodeId?: string;
}

/** Plays `kind` unless a cue just played; resolves true when the user heard one. */
function cue(lastCue: { current: LastCue }, kind: NotificationSoundKind): Promise<boolean> {
  if (claimCue(lastCue, kind))
    lastCue.current.playback = playConfiguredNotificationSound(kind).catch(() => false);
  return lastCue.current.playback ?? Promise.resolve(false);
}

/**
 * The event's desktop notification, in one window of the desktop app only and
 * silent when the app's own cue was heard.
 */
function notify(input: AttentionInput, context: AttentionContext, playback: Promise<boolean>) {
  const { nodeId, windowScope } = context;
  const { attentionId, environmentId, projectId, reason, tabId, occurredAt, failureReason } = input;
  void playback.then(async (silent) => {
    const key = environmentKey({
      backendId: (nodeId as BackendId | undefined) ?? commandNodeKeyId(windowScope),
      environmentId,
    });
    if (!(await claimAttentionNotification(attentionId, key))) return;
    const notification = {
      environmentId,
      projectId,
      reason,
      tabId,
      occurredAt,
      ...(failureReason ? { failureReason } : {}),
      silent,
      ...(nodeId ? { remote: remoteAttentionTarget(nodeId, projectId, environmentId) } : {}),
    };
    // Loaded with the first notification, so startup does without it.
    const { notificationReady, showAttentionDesktopNotification } =
      await import("@/lib/attention-desktop-notification");
    await notificationReady(notification);
    showAttentionDesktopNotification(notification);
  });
}

/**
 * One attention event, from this window's node or another one, under the same
 * settings and coalescing.
 *
 * An agent blocked on the user gets the "agent question" cue and a desktop
 * notification, each behind its own setting, unless its environment is on
 * screen in the focused window. A credential card may be on a hidden tab, so
 * its cue plays even there; the desktop notification never does, in any
 * window, because the app is already in front of the user.
 *
 * An agent that failed or finished gets the "agent stopped" cue unless its
 * environment is on screen, and a desktop notification behind the setting for
 * that outcome, unless the user is looking at it: a window left behind another
 * application still notifies.
 *
 * Work that an update or restart of Orkestrator cut off comes as one event per
 * machine and is told quietly: no cue, and a silent notification.
 */
function alertAttention(input: AttentionInput, context: AttentionContext): void {
  const { visibleEnvironmentId, lastCue } = context;
  const { reason } = input;
  const onScreen = input.environmentId === visibleEnvironmentId;
  const viewed = onScreen && isWindowForeground();
  const settings = soundSettings();
  let playback = Promise.resolve(false);
  if (isInputNeededAttentionReason(reason)) {
    if (viewed && !input.credentialRequest) return;
    if (settings.agentQuestion) playback = cue(lastCue, "agent-question");
    if (settings.questionDesktopNotification && !viewed) notify(input, context, playback);
    return;
  }
  if (isInterruption(input.failureReason)) playback = Promise.resolve(true);
  else if (!onScreen && settings.agentStopped) playback = cue(lastCue, "agent-stopped");
  const wanted = isFinishedAttentionReason(reason)
    ? settings.finishedDesktopNotification
    : settings.failureDesktopNotification;
  if (wanted && !viewed) notify(input, context, playback);
}

/**
 * Plays the "agent stopped" cue from the backend's `environment-attention`
 * events (each with a dedupe id), and primes Web Audio on the first
 * user gesture. An environment already on screen stays quiet: that is this
 * client's own presentation decision, as is the cue being a sound at all.
 *
 * On/off stays in the shared config rather than per device: it says which
 * events deserve an alert, and a device that should be silent (a phone, a
 * muted desktop) already has its own mute. Moving it per device would bring
 * back browser-local state with no synced default for a new client.
 *
 * An event missed while disconnected is not replayed, because a late sound is
 * not state. The one exception is silent: the node keeps what an update or
 * restart cut off until a window asks for it, which this one does once it
 * listens and whenever the node's stream opens anew.
 *
 * Plays the "coordinator report" cue from `coordinator-wake-attention` on the
 * same terms: once per wake, quiet while that coordinator's page is on screen in
 * a visible window. A backend that predates the event simply never sends it.
 *
 * An attention event whose reason means the agent needs input (a question, an
 * approval, a plan) gets the "agent question" cue and a desktop notification
 * instead, and a failure or a finish can raise a desktop notification of its
 * own; see {@link alertAttention}. In the desktop app the window also reports
 * what needs the user, for the app icon's badge.
 *
 * The window also alerts for every other node, through the window's
 * attention service ({@link useRemoteNodeAttention}, plan item 5001). While
 * another node is shown in the central region, none of this node's
 * environments is on screen.
 */
export function useNotificationSoundService(): void {
  const selectedEnvironmentId = useVisibleEnvironmentId();
  const agentStoppedSoundEnabled = useConfigStore(
    (state) =>
      normalizeNotificationSoundSettings(state.config.global.notificationSounds).agentStopped,
  );
  const prMergedSoundEnabled = useConfigStore(
    (state) => normalizeNotificationSoundSettings(state.config.global.notificationSounds).prMerged,
  );
  const coordinatorReportSoundEnabled = useConfigStore(
    (state) =>
      normalizeNotificationSoundSettings(state.config.global.notificationSounds).coordinatorReport,
  );
  const agentQuestionSoundEnabled = useConfigStore(
    (state) =>
      normalizeNotificationSoundSettings(state.config.global.notificationSounds).agentQuestion,
  );
  // Shared, so a worker's stop and the wake it causes in one moment are one cue.
  const lastCueRef = useRef<LastCue>({
    at: Number.NEGATIVE_INFINITY,
    kind: null,
  });
  // Wake events arrive on the window's own stream, so they are its command node's.
  const { windowScope } = useScopesWithCommandFallback();
  const commandNodeId = windowScope.commandScope().nodeId;
  const commandNodeIdRef = useRef(commandNodeId);
  const windowScopeRef = useRef(windowScope);
  useEffect(() => {
    commandNodeIdRef.current = commandNodeId;
    windowScopeRef.current = windowScope;
  }, [commandNodeId, windowScope]);
  // Another node shown in the central region hides this node's selection.
  const otherNodeShown = useRemoteWorkspaceStore((state) => state.active !== null);
  const visibleEnvironmentId = otherNodeShown ? null : selectedEnvironmentId;
  const visibleEnvironmentRef = useRef(visibleEnvironmentId);
  useEffect(() => {
    visibleEnvironmentRef.current = visibleEnvironmentId;
  }, [visibleEnvironmentId]);
  // An event can arrive before the settings do. It waits for them, and what is
  // on screen is judged when it is delivered.
  const heldRef = useRef<(() => void)[]>([]);
  const deliver = useCallback((alert: () => void) => {
    if (settingsKnown()) return alert();
    heldRef.current.push(alert);
    if (heldRef.current.length > HELD_ATTENTION_LIMIT) heldRef.current.shift();
  }, []);
  const known = useConfigStore((state) => state.hasLoaded || state.error !== null);
  useEffect(() => {
    if (known) for (const alert of heldRef.current.splice(0)) alert();
  }, [known]);
  // Only the node the window shows can have its environment on screen.
  useRemoteNodeAttention((nodeId, event) =>
    deliver(() =>
      alertAttention(event, {
        windowScope: windowScopeRef.current,
        visibleEnvironmentId: shownEnvironmentOn(windowScopeRef.current, nodeId),
        lastCue: lastCueRef,
        nodeId,
      }),
    ),
  );
  useEffect(() => startAttentionReports(windowScope), [windowScope]);

  useEffect(() => {
    let disposed = false;
    const seen = new BoundedKeySet(ATTENTION_DEDUPE_LIMIT);
    const receive = (attention: unknown) => {
      // The payload crosses a process boundary; validate rather than trust.
      if (!isEnvironmentAttentionEvent(attention)) return;
      if (!seen.add(attention.attentionId)) return;
      deliver(() =>
        alertAttention(attention, {
          windowScope: windowScopeRef.current,
          visibleEnvironmentId: visibleEnvironmentRef.current,
          lastCue: lastCueRef,
        }),
      );
    };
    // Shown even if this effect ends first: the node has given it away.
    const takeNotice = () => void takeInterruptionNotice(commandBackendClient).then(receive);
    const stops: UnlistenFn[] = [];
    const subscribe = (event: string, handler: (payload: unknown) => void) =>
      listen<unknown>(event, ({ payload }) => handler(payload)).then((unlisten) => {
        if (disposed) unlisten();
        else stops.push(unlisten);
      });
    void subscribe(ENVIRONMENT_ATTENTION_EVENT, receive)
      .then(() => {
        if (!disposed) takeNotice();
      })
      .catch(() => undefined);
    void subscribe(NATIVE_EVENT_STREAM_CONNECTED_EVENT, takeNotice).catch(() => undefined);
    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, [deliver]);

  useEffect(() => {
    let disposed = false;
    let stop: UnlistenFn | null = null;
    const seen = new BoundedKeySet(ATTENTION_DEDUPE_LIMIT);
    void listen<unknown>(COORDINATOR_WAKE_ATTENTION_EVENT, (event) => {
      if (!isCoordinatorWakeAttentionEvent(event.payload)) return;
      const { attentionId, projectId } = event.payload;
      if (!seen.add(attentionId)) return;
      deliver(() => {
        if (coordinatorOnScreen(windowScopeRef.current, commandNodeIdRef.current, projectId))
          return;
        if (!soundSettings().coordinatorReport) return;
        void cue(lastCueRef, "coordinator-report");
      });
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      stop?.();
    };
  }, [deliver]);

  useEffect(() => {
    if (
      !agentStoppedSoundEnabled &&
      !prMergedSoundEnabled &&
      !coordinatorReportSoundEnabled &&
      !agentQuestionSoundEnabled
    )
      return;
    let priming = false;
    let disposed = false;
    const prime = () => {
      if (priming) return;
      priming = true;
      void primeNotificationSounds().then((ready) => {
        priming = false;
        if (!ready || disposed) return;
        window.removeEventListener("pointerdown", prime);
        window.removeEventListener("keydown", prime);
      });
    };
    window.addEventListener("pointerdown", prime);
    window.addEventListener("keydown", prime);
    return () => {
      disposed = true;
      window.removeEventListener("pointerdown", prime);
      window.removeEventListener("keydown", prime);
    };
  }, [
    agentStoppedSoundEnabled,
    prMergedSoundEnabled,
    coordinatorReportSoundEnabled,
    agentQuestionSoundEnabled,
  ]);
}

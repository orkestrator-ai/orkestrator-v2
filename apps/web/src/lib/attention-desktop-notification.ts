import { unreadFailures, type UnreadFailure } from "@orkestrator/protocol/attention-list";
import {
  isFinishedAttentionReason,
  isInputNeededAttentionReason,
  type EnvironmentAttentionEvent,
} from "@orkestrator/protocol/environment-attention";
import { failureReason, isInterruption } from "@orkestrator/protocol/failure-reasons";
import type { BackendId } from "@orkestrator/protocol/federation";
import { recordUnreadFailures } from "@orkestrator/protocol/node-summaries";
import { unreadFailureWords, unreadWords } from "@/lib/attention-words";
import { portalStore } from "@/lib/portal/portal-store";
import { environmentStore } from "@/stores/environmentStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { openAttentionWork } from "@/lib/alert-navigation";
import { appCommandScope } from "@/lib/node-scope-slots";
import { useAlertsStore } from "@/stores/alertsStore";

/** What this client may do with desktop notifications. */
export type DesktopNotificationPermission = NotificationPermission | "unsupported";

/** Notifications kept reachable until closed, so their click handler survives. */
const MAX_OPEN_NOTIFICATIONS = 32;
const open = new Set<Notification>();

function notificationApi(): typeof Notification | null {
  if (typeof window === "undefined") return null;
  return typeof window.Notification === "function" ? window.Notification : null;
}

/**
 * The desktop app grants its own renderer the permission outright; a browser
 * client starts at "default" until the user allows it from Settings.
 */
export function desktopNotificationPermission(): DesktopNotificationPermission {
  return notificationApi()?.permission ?? "unsupported";
}

/** Ask the browser for permission. Call only from a user gesture. */
export async function requestDesktopNotificationPermission(): Promise<DesktopNotificationPermission> {
  const api = notificationApi();
  if (!api) return "unsupported";
  if (api.permission !== "default") return api.permission;
  try {
    return await api.requestPermission();
  } catch {
    return api.permission;
  }
}

/**
 * How long a failure whose event names no tab waits for its record, which says
 * whether a build failed. The event and the record are announced together, so
 * it is normally there at once.
 */
const FAILURE_RECORD_WAIT_MS = 1_500;
const recordWaits = new Set<() => void>();

/** What a failure's event is about, with what its owner recorded at the event's own time. */
function notifiedFailure(input: AttentionNotification): UnreadFailure {
  const { environmentId, occurredAt, remote } = input;
  const tabId = input.tabId ?? listedTab(input);
  const reason = failureReason(input.failureReason);
  const told = { at: occurredAt, ...(reason ? { reason } : {}) };
  if (tabId) return { tabId, ...told };
  const summary = portalStore.store
    .getState()
    .nodes.find(({ nodeId }) => nodeId === remote?.nodeId)
    ?.environments.find(({ ref }) => ref.environmentId === environmentId);
  const record = remote
    ? undefined
    : appCommandScope().store(environmentStore).getState().getEnvironmentById(environmentId);
  const recorded = record
    ? recordUnreadFailures(record as unknown as Record<string, unknown>)
    : summary?.hasUnreadWork
      ? unreadFailures(summary)
      : [];
  return recorded.find(({ at }) => at === occurredAt) ?? told;
}

const attributed = ({ tabId, source }: UnreadFailure): boolean => !!tabId || !!source;

/**
 * Settles once the notification can say what failed, or after a short wait:
 * then it says only that something did. At once for anything but a failure
 * without a tab, and for work a planned stop cut off, which is no failure. `cancelNotificationWaits` ends every wait.
 */
export function notificationReady(input: AttentionNotification): Promise<void> {
  const known = () =>
    isInputNeededAttentionReason(input.reason) ||
    isFinishedAttentionReason(input.reason) ||
    isInterruption(input.failureReason) ||
    attributed(notifiedFailure(input));
  if (known()) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = () => {
      clearTimeout(timer);
      for (const off of subscriptions) off();
      recordWaits.delete(stop);
      resolve();
    };
    const check = () => {
      if (known()) stop();
    };
    const timer = setTimeout(stop, FAILURE_RECORD_WAIT_MS);
    const subscriptions = [
      useAlertsStore.subscribe(check),
      input.remote
        ? portalStore.store.subscribe(check)
        : appCommandScope().store(environmentStore).subscribe(check),
    ];
    recordWaits.add(stop);
  });
}

/** Ends every wait of `notificationReady`; its notification then shows as it is. */
export function cancelNotificationWaits(): void {
  for (const stop of Array.from(recordWaits)) stop();
}

interface NotificationCopy {
  /** Its own per kind, so a finish never replaces a question still unanswered. */
  tag: "question" | "failure" | "finished";
  title: string;
  body: (label: string | null) => string;
}

function copyFor(input: AttentionNotification): NotificationCopy {
  const { reason } = input;
  if (isInterruption(input.failureReason))
    return {
      tag: "failure",
      title: unreadFailureWords({ reason: input.failureReason }),
      // One notification stands for every agent the stop cut off.
      body: (label) =>
        `${label ? `${label}: ` : ""}work may be unfinished. Other agents may have been cut off too.`,
    };
  if (isInputNeededAttentionReason(reason))
    return {
      tag: "question",
      title: unreadWords(reason).title,
      body: (label) =>
        label ? `${label}: waiting for your answer.` : "An agent is waiting for your answer.",
    };
  return isFinishedAttentionReason(reason)
    ? {
        tag: "finished",
        title: unreadWords("agent_finished").title,
        body: (label) => label ?? "An agent finished its work.",
      }
    : {
        tag: "failure",
        title: unreadFailureWords(notifiedFailure(input)),
        body: (label) => label ?? "Something stopped on an error.",
      };
}

/** A local notification is this window's own node's: its environments and projects. */
function environmentLabel(environmentId: string, projectId: string): string | null {
  const scope = appCommandScope();
  const environment = scope
    .store(environmentStore)
    .getState()
    .environments.find((candidate) => candidate.id === environmentId);
  const project = scope
    .store(projectStore)
    .getState()
    .projects.find((candidate) => candidate.id === projectId);
  const name =
    environment?.projectHome && environment.name === "project-home"
      ? "Project home"
      : environment?.name;
  return [project?.name, name].filter(Boolean).join(" · ") || null;
}

export interface AttentionNotification extends Pick<
  EnvironmentAttentionEvent,
  "environmentId" | "projectId" | "reason" | "tabId" | "occurredAt" | "failureReason"
> {
  /** True when the app plays its own cue, so the OS need not add one. */
  silent: boolean;
  /** Another node's environment, which this window's stores do not hold. */
  remote?: { nodeId: BackendId; label: string | null; home: boolean };
}

/**
 * The tab a notification without one is about, as the alerts list knows it: a
 * node that predates `tabId` on its events still reports the tab in its
 * summary, with the event's own time. Another time is another agent's work.
 */
function listedTab(input: AttentionNotification): string | undefined {
  if (isInputNeededAttentionReason(input.reason)) return undefined;
  const kind = isFinishedAttentionReason(input.reason) ? "finished" : "error";
  const nodeId = input.remote?.nodeId ?? null;
  for (const { nodeId: owner, active, target } of useAlertsStore.getState().rows)
    if (
      active &&
      owner === nodeId &&
      target.kind === kind &&
      target.environmentId === input.environmentId &&
      (target.failureAt ?? target.finishedAt) === input.occurredAt &&
      target.tabId
    )
      return target.tabId;
  return undefined;
}

/** Opens the environment at the agent's tab, on whichever node it is. */
function openNotified(
  input: AttentionNotification,
  label: string | null,
  shown: UnreadFailure | undefined,
): void {
  const { projectId, environmentId, remote } = input;
  let home = remote?.home ?? false;
  if (!remote) {
    const scope = appCommandScope();
    scope.store(uiStore).getState().setProjectCollapsed(projectId, false);
    home = scope
      .store(environmentStore)
      .getState()
      .environments.some((env) => env.id === environmentId && env.projectHome);
  }
  // The record may have been read since, or the failure cleared since.
  const now = shown && notifiedFailure(input);
  const failure = now && attributed(now) ? now : shown;
  openAttentionWork({
    nodeId: remote?.nodeId ?? null,
    projectId,
    environmentId,
    ...(failure ? { failure } : { tabId: input.tabId ?? listedTab(input) }),
    home,
    title: label ?? (remote ? "Machine" : "Environment"),
  });
}

/**
 * Shows a desktop notification that an agent waits on the user, failed or
 * finished. Names the project and environment only: attention events are
 * content-free and the notification is too. Clicking it brings the window
 * forward and opens the agent's tab. One notification per environment and
 * kind: a newer one replaces it rather than stacking.
 */
export function showAttentionDesktopNotification(input: AttentionNotification): boolean {
  const api = notificationApi();
  if (!api || api.permission !== "granted") return false;
  const { remote } = input;
  const label = remote ? remote.label : environmentLabel(input.environmentId, input.projectId);
  const copy = copyFor(input);
  const failure = copy.tag === "failure" ? notifiedFailure(input) : undefined;
  try {
    const notification = new api(copy.title, {
      body: copy.body(label),
      tag: `orkestrator-${copy.tag}:${remote ? `${remote.nodeId}:` : ""}${input.environmentId}`,
      silent: input.silent,
    });
    if (open.size >= MAX_OPEN_NOTIFICATIONS) {
      const oldest = open.values().next().value;
      if (oldest) {
        oldest.close();
        open.delete(oldest);
      }
    }
    open.add(notification);
    const release = () => open.delete(notification);
    notification.addEventListener("close", release);
    notification.addEventListener("error", release);
    notification.addEventListener("click", () => {
      release();
      window.focus();
      openNotified(input, label, failure);
      notification.close();
    });
    return true;
  } catch {
    // Some browsers only allow notifications from a service worker.
    return false;
  }
}

export const __testing = {
  openNotifications(): number {
    return open.size;
  },
  reset(): void {
    cancelNotificationWaits();
    open.clear();
  },
};

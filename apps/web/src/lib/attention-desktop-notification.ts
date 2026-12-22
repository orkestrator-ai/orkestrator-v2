import {
  isFinishedAttentionReason,
  isInputNeededAttentionReason,
  type EnvironmentAttentionEvent,
} from "@orkestrator/protocol/environment-attention";
import type { BackendId } from "@orkestrator/protocol/federation";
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

interface NotificationCopy {
  /** Its own per kind, so a finish never replaces a question still unanswered. */
  tag: "question" | "failure" | "finished";
  title: string;
  body: (label: string | null) => string;
}

function copyFor(reason: EnvironmentAttentionEvent["reason"]): NotificationCopy {
  if (isInputNeededAttentionReason(reason))
    return {
      tag: "question",
      title: reason === "agent_question" ? "Agent asked a question" : "Agent needs your input",
      body: (label) =>
        label ? `${label}: waiting for your answer.` : "An agent is waiting for your answer.",
    };
  return isFinishedAttentionReason(reason)
    ? {
        tag: "finished",
        title: "Agent finished",
        body: (label) => label ?? "An agent finished its work.",
      }
    : {
        tag: "failure",
        title: "Agent failed",
        body: (label) => label ?? "An agent stopped with a failure.",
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
  "environmentId" | "projectId" | "reason" | "tabId" | "occurredAt"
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
function openNotified(input: AttentionNotification, label: string | null): void {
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
  openAttentionWork({
    nodeId: remote?.nodeId ?? null,
    projectId,
    environmentId,
    tabId: input.tabId ?? listedTab(input),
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
  const copy = copyFor(input.reason);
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
      openNotified(input, label);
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
    open.clear();
  },
};

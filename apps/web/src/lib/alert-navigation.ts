/**
 * Opens what an alert is about, on whichever machine it is. Shared by every
 * surface that walks the attention list (`./attention-list`).
 */
import type { UnreadFailure } from "@orkestrator/protocol/attention-list";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toast } from "sonner";
import { openCoordinatorWorkTarget } from "@/lib/coordinator-work-navigation";
import { openMachineWorkspace } from "@/lib/federation/open-workspace";
import type { WorkspaceWorkTarget } from "@/lib/federation/workspace-request";
import { inEnvironment } from "@/lib/attention-list";
import { appCommandScope } from "@/lib/node-scope-slots";
import { useAutomationNoticeStore } from "@/lib/automation-alerts";
import { portalStore } from "@/lib/portal/portal-store";
import { requestGlobalSettings } from "@/lib/settings-navigation";
import { useAlertsStore, type WindowAlert } from "@/stores/alertsStore";
import { uiStore } from "@/stores/uiStore";

/** How long a click on a wait waits for the owner to name its tab. */
export const PENDING_TAB_MS = 15_000;

let pendingTab: (() => void) | null = null;

/** Drop a click still waiting for its tab (another click, or tests' `afterEach`). */
export function cancelPendingAlertNavigation(): void {
  pendingTab?.();
}

function tabKnown(row: WindowAlert) {
  const { target } = row;
  // The owner says which tab a request is on, or that it is on none.
  return target.kind !== "question" || !!target.request || (!!target.tabId && !target.provisional);
}

/**
 * A wait clicked before the owner's registry named its tab opens the
 * environment at once, then its tab as soon as the alert learns it. Leaving
 * the environment, another click, the alert resolving or a timeout cancel it.
 */
function awaitTab(row: WindowAlert, options: OpenAlertOptions) {
  cancelPendingAlertNavigation();
  const environmentId = inEnvironment(row.target) ? row.target.environmentId : null;
  const stop = () => {
    clearTimeout(timer);
    unsubscribe();
    unwatchSelection();
    if (pendingTab === stop) pendingTab = null;
  };
  const timer = setTimeout(stop, PENDING_TAB_MS);
  const unsubscribe = useAlertsStore.subscribe((state) => {
    const current = state.rows.find((candidate) => candidate.id === row.id);
    if (!current?.active || current.removed) return stop();
    if (!tabKnown(current)) return;
    stop();
    openAlert(current, options);
  });
  // Selection is this window's own; another machine's workspace has none here.
  const ui = row.nodeId ? null : appCommandScope().store(uiStore);
  let selected = ui ? ui.getState().selectedEnvironmentId : null;
  const unwatchSelection = !ui
    ? () => undefined
    : ui.subscribe((state) => {
        if (state.selectedEnvironmentId === selected) return;
        selected = state.selectedEnvironmentId;
        if (selected !== environmentId) stop();
      });
  pendingTab = stop;
}

/**
 * Whether the alert's machine can be opened now. A cached leaf row must never
 * be mistaken for a local id during reconnect.
 */
export function alertMachineAvailable({ nodeId }: Pick<WindowAlert, "nodeId">): boolean {
  if (!nodeId) return true;
  const { selfId, nodes } = portalStore.getState();
  return !!selfId && nodes.some((node) => node.nodeId === nodeId && node.available);
}

export interface OpenAlertOptions {
  /** The user goes on typing there: focus the tab's composer once it shows. */
  focusComposer?: boolean;
}

/** Opens what the alert is about; false when its machine cannot be reached. */
function openAlert(row: WindowAlert, { focusComposer }: OpenAlertOptions): boolean {
  const { nodeId, target } = row;
  // There is nothing left to open: say in full what the row may cut short.
  if (target.kind === "deletion") {
    toast.message(row.title, {
      description: [
        [row.machine, row.subtitle].filter(Boolean).join(" · "),
        "Orkestrator tries again after its next update.",
      ].join("\n"),
      descriptionClassName: "whitespace-pre-line",
    });
    return true;
  }
  if (!alertMachineAvailable(row)) {
    toast.error(`${row.machine} is unavailable`);
    return false;
  }
  if (target.kind === "account") {
    requestGlobalSettings(target.platform, nodeId);
    return true;
  }
  // What it said is read from its owner; the environment may be long gone.
  if (target.kind === "automation") {
    useAutomationNoticeStore.getState().show(row);
    return true;
  }
  // Its transcript says what it did last, and a message there sets it going.
  if (target.kind === "coordinator") {
    openMachineWorkspace({
      connectionId: nodeId ?? "",
      projectId: target.projectId,
      boardTab: "coordinator",
      title: row.title,
    });
    return true;
  }
  openAttentionWork({
    nodeId,
    projectId: target.projectId,
    environmentId: target.environmentId,
    // A guessed tab is not opened: the owner's answer may name another one.
    tabId: tabKnown(row) ? target.tabId : undefined,
    interactionId: target.interactionId,
    // The environment's own failure has no turn to open.
    ...(target.kind === "error" && target.cause === "turn"
      ? {
          failure: {
            ...(target.tabId ? { tabId: target.tabId } : {}),
            ...(target.failureAt ? { at: target.failureAt } : {}),
            ...(target.failureSource ? { source: target.failureSource } : {}),
          },
        }
      : {}),
    focusComposer,
    home: target.home,
    title: row.title,
  });
  return true;
}

/**
 * Opens an environment at the tab that needs the user, on whichever machine it
 * is. A failure opens as it does from the environment's row: its tab with the
 * error in view, its build or its review. Other work no tab owns opens the
 * environment alone: any tab would be a guess.
 */
export function openAttentionWork(work: {
  /** null is this window's own node. */
  nodeId: BackendId | null;
  projectId: string;
  environmentId: string;
  tabId?: string;
  interactionId?: string;
  focusComposer?: boolean;
  /** Set when an agent, a build or a review failed. */
  failure?: UnreadFailure;
  home?: boolean;
  title: string;
}): void {
  const { nodeId, projectId, environmentId, tabId, failure } = work;
  const workTarget: WorkspaceWorkTarget = failure
    ? {
        type: "failure",
        projectId,
        environmentId,
        failures: [failure],
        ...(work.focusComposer ? { focusComposer: true as const } : {}),
      }
    : {
        type: "worker-tab",
        projectId,
        environmentId,
        tabId,
        interactionId: work.interactionId,
        ...(work.focusComposer ? { focusComposer: true as const } : {}),
      };
  openMachineWorkspace({
    connectionId: nodeId ?? "",
    projectId,
    environmentId,
    title: work.title,
    boardTab: work.home ? "home" : undefined,
    workTarget,
  });
  if (!nodeId && (tabId || failure)) openCoordinatorWorkTarget(workTarget);
}

/** A click on an alert: opens it, and marks it read once it could be opened. */
export function activateAlert(row: WindowAlert, options: OpenAlertOptions = {}): void {
  cancelPendingAlertNavigation();
  if (!openAlert(row, options)) return;
  // Read only once the user has reached what the alert is about.
  useAlertsStore.getState().markRead(row.id);
  if (row.active && !tabKnown(row)) awaitTab(row, options);
}

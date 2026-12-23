/**
 * What an automation had nobody else to tell, as the alerts list shows it: a
 * result whose agent tab was closed, or an automation that paused itself. The
 * automation's own record holds the text until the user dismisses it, so a row
 * carries only its ids.
 */
import type { BackendId } from "@orkestrator/protocol/federation";
import { create } from "zustand";
import * as backend from "@/lib/backend";
import { createScheduledJobsApi, type ScheduledJobsApi } from "@/lib/backend/scheduled-jobs";
import { portalStore } from "@/lib/portal/portal-store";
import { routedBackendClient } from "@/lib/portal/routed-backend-client";
import { removable, useAlertsStore, type WindowAlert } from "@/stores/alertsStore";

type NoticeApi = Pick<
  ScheduledJobsApi,
  "listScheduledJobs" | "getScheduledJob" | "dismissAutomationNotice"
>;

/** The automations of the window's own machine (`null`) or of another one. */
export function automationApiOn(nodeId: BackendId | null): NoticeApi {
  return nodeId ? createScheduledJobsApi(routedBackendClient(portalStore, nodeId)) : backend;
}

interface AutomationNoticeState {
  /** The alert whose notice is open. */
  row: WindowAlert | null;
  show: (row: WindowAlert) => void;
  close: () => void;
}

export const useAutomationNoticeStore = create<AutomationNoticeState>()((set) => ({
  row: null,
  show: (row) => set({ row }),
  close: () => set({ row: null }),
}));

/**
 * Takes a row off the list. An automation's notice is dismissed at its owner
 * too, so it goes from every window and stops counting toward its limit.
 */
export function removeAlert(row: WindowAlert): void {
  if (!removable(row)) return;
  useAlertsStore.getState().remove(row.id);
  if (row.target.kind !== "automation" || !row.active) return;
  // Already hidden here; an owner that cannot be reached keeps its copy.
  void automationApiOn(row.nodeId)
    .dismissAutomationNotice(row.target.scheduleId, row.target.noticeId)
    .catch(() => undefined);
}

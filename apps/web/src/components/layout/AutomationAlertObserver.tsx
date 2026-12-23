import { lazy, Suspense, useEffect } from "react";
import type { BackendId } from "@orkestrator/protocol/federation";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";
import type { ScheduledJobSummary } from "@orkestrator/protocol/scheduled-jobs";
import { automationApiOn, useAutomationNoticeStore } from "@/lib/automation-alerts";
import { subscribeCommandNodeEvents, subscribeNodeEvents } from "@/lib/federation/node-events";
import { useAlertsStore, type AlertSource } from "@/stores/alertsStore";
import { useConfigStore } from "@/stores/configStore";
import { useProjectStore } from "@/stores/projectStore";

const AutomationNoticeDialog = lazy(() =>
  import("@/components/automations/AutomationNoticeDialog").then((module) => ({
    default: module.AutomationNoticeDialog,
  })),
);

/** null once nobody reads the machine any more. */
export type OnAutomationRead = (nodeId: BackendId | null, read: "read" | "failed" | null) => void;

/** The refusal of a machine whose automations are turned off: it has nothing to say. */
const TURNED_OFF = /experimental and turned off/;

/**
 * One machine's automation notices that wait in the alerts pane. The jobs'
 * own records are the source: read at the start, after a gap and whenever one
 * changes.
 */
export function AutomationObserver({
  nodeId,
  machine,
  onRead,
}: {
  nodeId: BackendId | null;
  machine?: string;
  onRead: OnAutomationRead;
}) {
  const retry = useAlertsStore((state) => state.retryRevision);
  const loaded = useConfigStore((state) => state.hasLoaded);
  const enabled = useConfigStore((state) => state.config.global.experimentalScheduling === true);
  const projects = useProjectStore((state) => state.projects);
  // This machine's own switch is known; another's is learned from its answer.
  const reading = nodeId !== null || (loaded && enabled);
  useEffect(() => () => onRead(nodeId, null), [nodeId, onRead]);
  useEffect(() => {
    if (!reading) {
      if (loaded) {
        reconcile(nodeId, []);
        onRead(nodeId, null);
      }
      return;
    }
    let generation = 0;
    let stopped = false;
    const refresh = () => {
      const current = ++generation;
      const valid = () => !stopped && current === generation;
      automationApiOn(nodeId)
        .listScheduledJobs()
        .then(
          ({ schedules }) => {
            if (!valid()) return;
            const names = new Map(projects.map((project) => [project.id, project.name]));
            reconcile(
              nodeId,
              // Another machine's answer: an unknown shape holds nothing to show.
              (schedules ?? []).flatMap((job) => noticeSources(job, nodeId, machine, names)),
            );
            onRead(nodeId, "read");
          },
          (error: unknown) => {
            if (!valid()) return;
            const off = TURNED_OFF.test(error instanceof Error ? error.message : String(error));
            if (off) reconcile(nodeId, []);
            onRead(nodeId, off ? null : "failed");
          },
        );
    };
    const subscriber = {
      events: [RESOURCE_CHANGED_EVENT],
      onEvent: (_event: string, payload: unknown) => {
        if ((payload as { resource?: unknown } | null)?.resource === "scheduled-job") refresh();
      },
      onResync: refresh,
    };
    const stop = nodeId
      ? subscribeNodeEvents(nodeId, subscriber)
      : subscribeCommandNodeEvents(subscriber);
    refresh();
    return () => {
      stopped = true;
      stop();
    };
  }, [nodeId, machine, reading, loaded, projects, onRead, retry]);
  return nodeId === null ? <OpenNotice /> : null;
}

function OpenNotice() {
  const row = useAutomationNoticeStore((state) => state.row);
  return row ? (
    <Suspense fallback={null}>
      <AutomationNoticeDialog key={row.id} row={row} />
    </Suspense>
  ) : null;
}

function reconcile(nodeId: BackendId | null, sources: AlertSource[]) {
  useAlertsStore
    .getState()
    .reconcile((row) => row.nodeId === nodeId && row.target.kind === "automation", sources);
}

function noticeSources(
  job: ScheduledJobSummary,
  nodeId: BackendId | null,
  machine: string | undefined,
  projects: ReadonlyMap<string, string>,
): AlertSource[] {
  return (job.watch?.notices ?? []).flatMap((notice): AlertSource[] => {
    if (notice.channel !== "alerts") return [];
    const project = notice.projectId ? projects.get(notice.projectId) : undefined;
    return [
      {
        nodeId,
        machine,
        title: notice.title,
        subtitle: ["Automation", project].filter(Boolean).join(" · "),
        since: Date.parse(notice.at),
        target: {
          kind: "automation",
          scheduleId: job.id,
          noticeId: notice.id,
          notice: notice.kind,
          ...(notice.projectId ? { projectId: notice.projectId } : {}),
          ...(notice.environmentId ? { environmentId: notice.environmentId } : {}),
        },
      },
    ];
  });
}

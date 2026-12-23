import { useEffect, useState } from "react";
import type { AutomationNotice } from "@orkestrator/protocol/automation-events";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { openAttentionWork } from "@/lib/alert-navigation";
import { automationApiOn, removeAlert, useAutomationNoticeStore } from "@/lib/automation-alerts";
import type { WindowAlert } from "@/stores/alertsStore";
import { useEnvironmentStore } from "@/stores/environmentStore";

/**
 * What an automation reported in the alerts pane, read from its own record.
 * It offers the environment it happened in while that still exists.
 */
export function AutomationNoticeDialog({ row }: { row: WindowAlert }) {
  const target = row.target.kind === "automation" ? row.target : null;
  const scheduleId = target?.scheduleId;
  const noticeId = target?.noticeId;
  const { nodeId } = row;
  const [read, setRead] = useState<{ notice?: AutomationNotice; error?: string } | null>(null);
  const here = useEnvironmentStore((state) =>
    state.environments.some((environment) => environment.id === target?.environmentId),
  );
  const close = useAutomationNoticeStore((state) => state.close);

  useEffect(() => {
    if (!scheduleId) return;
    let stopped = false;
    automationApiOn(nodeId)
      .getScheduledJob(scheduleId)
      .then(
        (job) =>
          !stopped && setRead({ notice: job.watch?.notices.find(({ id }) => id === noticeId) }),
        (error: unknown) =>
          !stopped && setRead({ error: error instanceof Error ? error.message : String(error) }),
      );
    return () => {
      stopped = true;
    };
  }, [nodeId, scheduleId, noticeId]);

  if (!target) return null;
  const { projectId, environmentId } = target;
  // Another machine's environments are not held here; its workspace says if one is gone.
  const openable = projectId && environmentId && (nodeId !== null || here);
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>{row.title}</DialogTitle>
          <DialogDescription>
            {[row.machine, row.subtitle, new Date(row.at).toLocaleString()]
              .filter(Boolean)
              .join(" · ")}
          </DialogDescription>
        </DialogHeader>
        {!read ? (
          <div role="status" aria-label="Loading what it said" className="space-y-2">
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-2/3" />
          </div>
        ) : read.error ? (
          <p role="alert" className="text-sm text-failure">
            {read.error}
          </p>
        ) : (
          <p className="max-h-[50vh] overflow-y-auto whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">
            {read.notice?.body ?? "This was already dismissed."}
          </p>
        )}
        <DialogFooter className="gap-2">
          <Button
            variant="ghost"
            onClick={() => {
              removeAlert(row);
              close();
            }}
          >
            Dismiss
          </Button>
          {openable ? (
            <Button
              onClick={() => {
                close();
                openAttentionWork({ nodeId, projectId, environmentId, title: row.title });
              }}
            >
              Open environment
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

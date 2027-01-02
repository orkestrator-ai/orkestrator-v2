import { useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { describeRestartImpact } from "@/components/settings/restart-impact";
import { resolveNodeActionRequest } from "@/lib/portal/action-request-calls";
import type { NodeActionRequestView } from "@/lib/portal/portal-store";

/**
 * A coordinator was asked to restart Orkestrator at once on machines where
 * work runs. Interrupting it is the user's decision, so they see what a
 * restart cuts short on each machine and confirm, or decline and lose
 * nothing. Without "at once" a coordinator's restart waits for the work and
 * never comes here.
 */
export function MachineRestartApprovalDialog({
  request,
  onSettled,
}: {
  request: NodeActionRequestView;
  onSettled: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const machines = request.machineRestarts?.machines ?? [];
  const one = request.targets.length === 1 ? request.targets[0] : undefined;

  const decide = async (decision: "approve" | "reject") => {
    setBusy(true);
    try {
      const resolved = await resolveNodeActionRequest(
        request.requestId,
        decision,
        undefined,
        request.owner,
      );
      if (decision === "approve") {
        if (resolved.state === "approved" || resolved.state === "executed") {
          toast.success("Restarting", { description: "The Coordinator reports the outcome." });
        } else toast.warning("Not restarted", { description: resolved.result?.message });
      }
    } catch (error) {
      toast.error("Could not resolve the request", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      setBusy(false);
      onSettled();
    }
  };

  return (
    // Like the other coordinator requests, it stays until approved or declined.
    <Dialog open>
      <DialogContent
        size="lg"
        data-testid="machine-restart-request"
        className={Z_FULLSCREEN_DIALOG}
        overlayClassName={Z_FULLSCREEN_DIALOG}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            Restart Orkestrator now on {one ? one.nodeName : `${request.targets.length} machines`}?
          </DialogTitle>
          <DialogDescription>
            {request.ownerName ? `The Coordinator on ${request.ownerName} asks. ` : ""}
            Restarting now interrupts the work below. Build pipelines go on afterwards; other agents
            stay interrupted until you send them a message. The computers and their containers keep
            running.
            {one ? "" : " The machines restart one after another."}
          </DialogDescription>
        </DialogHeader>
        <ul
          className="max-h-[50vh] divide-y divide-border/60 overflow-y-auto rounded-lg border border-border/70"
          aria-label="Interrupted work"
        >
          {request.targets.map((target, index) => {
            const impact = machines[index]?.impact;
            return (
              <li key={target.nodeId} className="space-y-0.5 px-3 py-2.5 text-sm">
                <p className="font-medium break-words text-foreground">{target.nodeName}</p>
                <p className="text-muted-foreground">
                  {impact
                    ? describeRestartImpact(impact)
                    : "What runs there could not be read. Work may be running."}
                </p>
              </li>
            );
          })}
        </ul>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => void decide("reject")}
          >
            Do not restart
          </Button>
          <Button
            type="button"
            variant="destructive"
            disabled={busy}
            onClick={() => void decide("approve")}
          >
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Restart now
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

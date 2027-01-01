import { useEffect, useRef, useState } from "react";
import { Loader2, Power } from "lucide-react";
import { toast } from "sonner";
import {
  isActiveHostUpdateJob,
  isHostIdle,
  type HostMaintenanceSnapshot,
  type HostRestartImpact,
  type HostUpdateDrain,
} from "@orkestrator/protocol/host-maintenance";
import {
  asSentence,
  HOST_RESTART_RETURN_MS,
  isActiveHostRestart,
  isCancellableHostRestart,
  type HostRestartJob,
  type HostRestartStatus,
} from "@orkestrator/protocol/host-restart";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Z_FULLSCREEN_DIALOG } from "@/constants/z-index";
import { describeRestartImpact } from "../restart-impact";
import type { MachineEntry } from "./machine-list";
import { FormError, MachineSection, errorText, formatMachineTime } from "./machine-ui";
import { useMachineMaintenance } from "./useMachineMaintenance";

const byHandText = (byHand: string | null | undefined) =>
  byHand ? ` To restart it by hand: ${byHand}` : "";

/** A finished request is told only while it says something about the process that runs now. */
function tellsOfRunningProcess(job: HostRestartJob, startedAt: string): boolean {
  return (job.state === "succeeded" ? job.startedAt : job.fromStartedAt) === startedAt;
}

/** What became of the last request, in the user's words; null when there is nothing to tell. */
export function describeMachineRestart(
  status: HostRestartStatus,
  view: { answering: boolean; overdue: boolean },
): { text: string; failed: boolean } | null {
  const { job, byHand } = status;
  if (!job) return null;
  const say = (text: string, failed = false) => ({ text, failed });
  if (isActiveHostRestart(job)) {
    if (view.overdue) {
      return say(
        `It has not come back in ${HOST_RESTART_RETURN_MS / 60_000} minutes.${byHandText(byHand)}`,
        true,
      );
    }
    if (job.state === "restarting") return say("Restarting. You see here when it is back.");
    if (!view.answering) {
      return say("It does not answer now: it is restarting, or the connection to it was lost.");
    }
    if (job.state === "requested" && job.drain === "now") return say("Restarts in a few seconds.");
    const limit = formatMachineTime(job.idleDeadline ?? undefined);
    return say(
      `Waits until no agent or pipeline is working.${limit ? ` If that is not before ${limit}, it does not restart.` : ""}`,
    );
  }
  if (!tellsOfRunningProcess(job, status.startedAt)) return null;
  if (job.state === "succeeded") {
    return say(
      `It is back: running since ${formatMachineTime(job.startedAt ?? undefined)} on version ${job.version}.${job.note ? ` ${job.note}` : ""}`,
    );
  }
  if (job.state === "cancelled") return say("The restart was cancelled. Nothing was interrupted.");
  return say(
    `It was not restarted: ${asSentence(job.error ?? "the restart failed")}${byHandText(byHand)}`,
    true,
  );
}

/** Why nothing can be asked of this machine now; null when a restart can be. */
function unavailableText(
  snapshot: HostMaintenanceSnapshot | null,
  connected: boolean,
): string | null {
  const restart = snapshot?.restart;
  if (!connected) {
    return `It is not connected, so it cannot be restarted from here.${byHandText(restart?.byHand)}`;
  }
  if (!snapshot) return null;
  if (!restart) {
    return `It runs Orkestrator ${snapshot.version}, which cannot be restarted from here. Update it, which restarts it too, or restart it on the machine itself.`;
  }
  if (!restart.available) {
    return `${restart.reason ?? "It cannot restart itself."}${byHandText(restart.byHand)}`;
  }
  if (isActiveHostUpdateJob(snapshot.job)) {
    return "An update is in progress, which restarts it anyway.";
  }
  return null;
}

/** True once a restart has been under way, without an answer from a new process, for too long. */
function useOverdue(jobId: string | null): boolean {
  const [overdue, setOverdue] = useState<string | null>(null);
  useEffect(() => {
    if (!jobId) return;
    const timer = setTimeout(() => setOverdue(jobId), HOST_RESTART_RETURN_MS);
    return () => clearTimeout(timer);
  }, [jobId]);
  return jobId !== null && overdue === jobId;
}

/**
 * Restarts Orkestrator on one machine: this page's own, or one its command
 * node reaches. The machine keeps the request and its outcome, so the section
 * tells the same when it is opened again, here or on another device
 * (docs/architecture/host-updates.md, "Restarting without an update").
 */
export function MachineRestartSection({
  machine,
  initial,
}: {
  machine: MachineEntry;
  initial: HostMaintenanceSnapshot | null;
}) {
  const { client, snapshot, error, accept } = useMachineMaintenance(machine, { initial });
  const [confirming, setConfirming] = useState(false);
  const [impact, setImpact] = useState<HostRestartImpact | null | "reading">("reading");
  const [sending, setSending] = useState<HostUpdateDrain | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  // Kept until the machine answered or the dialog opens anew, so that trying
  // again cannot restart it twice.
  const unanswered = useRef<{ requestId: string; drain: HostUpdateDrain } | null>(null);

  const restart = snapshot?.restart;
  const job = restart?.job ?? null;
  const active = isActiveHostRestart(job);
  const answering = client !== null && error === null;
  const overdue = useOverdue(
    job && active && (job.state === "restarting" || !answering) ? job.id : null,
  );
  const told = restart ? describeMachineRestart(restart, { answering, overdue }) : null;
  const unavailable = active ? null : unavailableText(snapshot, client !== null);

  const openConfirmation = async () => {
    setImpact("reading");
    setFailure(null);
    unanswered.current = null;
    setConfirming(true);
    try {
      setImpact((await client?.getHostRestartImpact()) ?? null);
    } catch {
      setImpact(null);
    }
  };

  const request = async (drain: HostUpdateDrain) => {
    if (!client) return;
    setSending(drain);
    setFailure(null);
    try {
      const lost = unanswered.current;
      if (lost && lost.drain !== drain) {
        // The other choice may have arrived. It is taken back while it still waits.
        const current = await client.getHostMaintenance(false);
        accept(current);
        const arrived = current.restart?.job;
        if (arrived?.requestId === lost.requestId) {
          if (isCancellableHostRestart(arrived)) {
            accept((await client.cancelHostRestart(arrived.id)).snapshot);
          } else if (arrived.state === "restarting" || arrived.state === "succeeded") {
            unanswered.current = null;
            setConfirming(false);
            return;
          }
        }
        unanswered.current = null;
      }
      unanswered.current ??= { requestId: crypto.randomUUID(), drain };
      const { requestId } = unanswered.current;
      const answer = await client.requestHostRestart({ requestId, drain });
      unanswered.current = null;
      accept(answer.snapshot);
      setConfirming(false);
    } catch (reason) {
      setFailure(`${errorText(reason)} You can try again; it is never restarted twice.`);
    } finally {
      setSending(null);
    }
  };

  const cancel = async () => {
    if (!client || !job) return;
    try {
      accept((await client.cancelHostRestart(job.id)).snapshot);
    } catch (reason) {
      toast.error("Could not cancel the restart", { description: errorText(reason) });
    }
  };

  const idle = impact !== null && impact !== "reading" && isHostIdle(impact);
  const since = formatMachineTime(restart?.startedAt);
  return (
    <MachineSection
      title="Restart"
      description={`Restarts Orkestrator, not the computer.${since ? ` Running since ${since}.` : ""}`}
      testId="machine-restart"
      action={
        isCancellableHostRestart(job) && client ? (
          <Button type="button" size="sm" variant="outline" onClick={() => void cancel()}>
            Cancel restart
          </Button>
        ) : (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="gap-1.5"
            disabled={!client || !restart || active || unavailable !== null}
            onClick={() => void openConfirmation()}
            aria-label={`Restart Orkestrator on ${machine.name}`}
          >
            <Power className="h-3.5 w-3.5" aria-hidden="true" />
            Restart…
          </Button>
        )
      }
    >
      {told ? (
        <p
          role="status"
          data-testid="machine-restart-status"
          className={
            told.failed
              ? "text-sm text-failure [overflow-wrap:anywhere]"
              : "text-sm text-zinc-300 [overflow-wrap:anywhere]"
          }
        >
          {active && !overdue ? (
            <Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          ) : null}
          {told.text}
        </p>
      ) : null}
      {unavailable ? (
        <p
          className="text-sm text-zinc-400 [overflow-wrap:anywhere]"
          data-testid="machine-restart-unavailable"
        >
          {unavailable}
        </p>
      ) : null}
      <AlertDialog open={confirming} onOpenChange={(open) => !sending && setConfirming(open)}>
        <AlertDialogContent className={Z_FULLSCREEN_DIALOG} overlayClassName={Z_FULLSCREEN_DIALOG}>
          <AlertDialogHeader>
            <AlertDialogTitle>Restart Orkestrator on {machine.name}?</AlertDialogTitle>
            <AlertDialogDescription>
              {snapshot?.worker
                ? "Only the backend in the worker's container restarts; the container keeps running. "
                : "The computer and its containers keep running. "}
              A restart ends agent turns and terminals there. Build pipelines go on afterwards.
              Other agents stay interrupted until you send them a message.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p
            data-testid="machine-restart-impact"
            className="rounded-md border border-border/60 p-3 text-sm"
          >
            <span className="font-medium">Running now: </span>
            {impact === "reading"
              ? "Checking…"
              : impact
                ? describeRestartImpact(impact)
                : "Could not be read. Work may be running."}
          </p>
          {failure ? <FormError message={failure} /> : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={sending !== null}>Cancel</AlertDialogCancel>
            <Button
              type="button"
              variant={idle ? "default" : "outline"}
              disabled={sending !== null || impact === "reading"}
              // Also on an idle machine: work that began since is not interrupted.
              onClick={() => void request("when-idle")}
            >
              {sending === "when-idle" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {idle ? "Restart" : "Restart when idle"}
            </Button>
            {idle ? null : (
              <Button
                type="button"
                variant="destructive"
                disabled={sending !== null || impact === "reading"}
                onClick={() => void request("now")}
              >
                {sending === "now" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                Restart now
              </Button>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </MachineSection>
  );
}

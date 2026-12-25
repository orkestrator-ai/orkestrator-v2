import { useState, type MouseEvent } from "react";
import { toast } from "sonner";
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
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { actionKey } from "@/lib/portal/action-request-key";
import type { ActionRequestDecision } from "@/lib/portal/action-requests";
import {
  approveDeletions,
  rejectDeletions,
  reviewDeletions,
  type DeletionNames,
  type DeletionOutcome,
  type DeletionReview,
  type DeletionRow,
} from "@/lib/portal/deletion-requests";
import type { NodeActionRequestView } from "@/lib/portal/portal-store";
import { usePortalNodes, usePortalSelfId } from "./FederationProvider";

type Dismiss = (request: NodeActionRequestView) => ActionRequestDecision | undefined;

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;

/** A failure list can name every environment, so it scrolls inside the message. */
const LONG_DESCRIPTION = "whitespace-pre-line max-h-[40dvh] overflow-y-auto";

function outcomeLine({ row, status, reason }: DeletionOutcome): string {
  const where = [row.projectName, row.nodeName].filter(Boolean).join(" · ");
  const why = reason ?? "No reason was given.";
  return `“${row.name}” (${where}): ${status === "unknown" ? "not confirmed. " : ""}${why}`;
}

/** One message follows the whole batch from start to end. */
async function approveAll(review: DeletionReview, dismiss: Dismiss) {
  const title = `Deleting ${plural(review.count, "environment")}…`;
  const id = toast.loading(title);
  const outcomes = await approveDeletions(review, dismiss, (soFar) => {
    const pending = soFar.filter((outcome) => outcome.status === "pending");
    if (!pending.length) return;
    const machines = Array.from(new Set(pending.map(({ row }) => row.nodeName)));
    const undeleted = soFar.filter(({ status }) => status === "failed" || status === "unknown");
    toast.loading(title, {
      id,
      descriptionClassName: LONG_DESCRIPTION,
      description: [
        `${soFar.length - pending.length} of ${soFar.length} finished. Waiting for ${machines.join(", ")}.`,
        ...undeleted.map(outcomeLine),
      ].join("\n"),
    });
  });
  if (!outcomes.length) {
    toast.dismiss(id);
    return;
  }
  const undeleted = outcomes.filter(({ status }) => status !== "deleted");
  const deleted = outcomes.length - undeleted.length;
  if (!undeleted.length) {
    toast.success(`Deleted ${plural(deleted, "environment")}.`, { id, description: undefined });
    return;
  }
  const total = plural(outcomes.length, "environment");
  const show = deleted ? toast.warning : toast.error;
  show(
    undeleted.some(({ status }) => status === "unknown")
      ? `Confirmed the deletion of ${deleted} of ${total}`
      : `Deleted ${deleted} of ${total}`,
    {
      id,
      description: undeleted.map(outcomeLine).join("\n"),
      descriptionClassName: LONG_DESCRIPTION,
      // It says what is left to do, so it stays until it is dismissed.
      duration: Infinity,
    },
  );
}

async function rejectAll(requests: NodeActionRequestView[], dismiss: Dismiss) {
  const failures = await rejectDeletions(requests, dismiss);
  if (!failures.length) return;
  toast.error(`Could not reject ${plural(failures.length, "deletion request")}`, {
    descriptionClassName: LONG_DESCRIPTION,
    description: failures
      .map(({ request, reason }) => {
        const names = request.targets.map(
          (target) => `“${target.environmentName ?? target.environmentId}”`,
        );
        return `${names.join(", ")}: ${reason}`;
      })
      .join("\n"),
  });
}

function DeletionList({
  rows,
  label,
  showReasons,
}: {
  rows: DeletionRow[];
  label: string;
  showReasons: boolean;
}) {
  return (
    <ul
      aria-label={label}
      className="min-w-0 divide-y divide-divider rounded-lg border border-divider text-sm"
    >
      {rows.map((row) => (
        <li
          key={row.key}
          className="flex flex-col items-start gap-2 px-3 py-2.5 [overflow-wrap:anywhere] sm:flex-row sm:items-center sm:justify-between"
        >
          <div className="min-w-0">
            <div className="font-medium">{row.name}</div>
            <div className="text-xs text-muted-foreground">
              {[row.projectName, row.nodeName].filter(Boolean).join(" · ")}
            </div>
            {showReasons &&
              row.reasons.map((reason) => (
                <div key={reason} className="mt-1 text-xs text-muted-foreground">
                  “{reason}”
                </div>
              ))}
            {row.skipped && (
              <div className="mt-1 text-xs text-destructive">Will be skipped. {row.skipped}</div>
            )}
          </div>
          {row.warnings.length > 0 && (
            <div className="flex flex-wrap gap-1 sm:max-w-[55%] sm:shrink-0 sm:justify-end">
              {row.warnings.map((warning) => (
                <span
                  key={warning}
                  className="rounded bg-amber-500/10 px-1.5 py-0.5 text-xs font-medium text-amber-700 dark:text-amber-300"
                >
                  {warning}
                </span>
              ))}
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

function requestedBy(requests: NodeActionRequestView[]): string {
  const owners = Array.from(new Set(requests.map((request) => request.ownerName)));
  const named = owners.filter((owner) => owner !== undefined);
  if (owners.length === 1) return `The Coordinator${named[0] ? ` on ${named[0]}` : ""}`;
  return `Coordinators on ${[...(named.length < owners.length ? ["this machine"] : []), ...named].join(", ")}`;
}

/**
 * Every environment the coordinators asked to delete, in one review: ticking
 * the box and pressing the main button deletes them all. The box covers only
 * what was listed when it was ticked, so a request that arrives later joins
 * the list and clears it, and so does one that becomes approvable. A request
 * that cannot be approved here is listed apart and can only be rejected.
 */
export function DeletionRequestsDialog({
  deletions,
  dismiss,
}: {
  deletions: NodeActionRequestView[];
  dismiss: Dismiss;
}) {
  const nodes = usePortalNodes();
  const selfId = usePortalSelfId();
  const names: DeletionNames = {
    machine: (nodeId) => nodes.find((node) => node.nodeId === nodeId)?.view.displayName,
    project: ({ owner, requestedBy: by }) =>
      nodes
        .find((node) => node.nodeId === (owner ?? selfId))
        ?.projects.find((project) => project.ref.projectId === by?.projectId)?.name,
  };
  const review = reviewDeletions(deletions, names);
  const { approvable, rows, count, blocked } = review;

  /**
   * The requests listed when the box was ticked, and whether each could be
   * approved then; null while it is not ticked.
   */
  const [confirmed, setConfirmed] = useState<ReadonlyMap<string, boolean> | null>(null);
  const [joined, setJoined] = useState(false);
  const isNew = (request: NodeActionRequestView) => {
    const couldApprove = confirmed?.get(actionKey(request));
    return couldApprove === undefined || (!couldApprove && approvable.includes(request));
  };
  if (confirmed && deletions.some(isNew)) {
    setConfirmed(null);
    setJoined(true);
  }
  const ticked = confirmed !== null;

  // The second click of a double click belongs to the popup it started on.
  const once = (decide: () => void) => (event: MouseEvent) => {
    if (event.detail > 1) return;
    setConfirmed(null);
    setJoined(false);
    decide();
  };
  const approve = once(() => {
    if (ticked) void approveAll(review, dismiss);
  });

  const reasons = Array.from(new Set(rows.flatMap((row) => row.reasons)));
  const oneReason = reasons.length === 1 && rows.every((row) => row.reasons.length === 1);
  const these = count === 1 ? "this deletion" : `these ${count} deletions`;
  return (
    <AlertDialog open>
      <AlertDialogContent
        data-testid="deletion-requests"
        size="2xl"
        className="flex flex-col"
        // A held Enter repeats: it must not answer a popup that has just opened.
        onKeyDownCapture={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
      >
        <AlertDialogHeader className="shrink-0">
          <AlertDialogTitle>
            {count
              ? `Delete ${plural(count, "environment")}?`
              : `${plural(blocked.length, "deletion request")} cannot be approved here`}
          </AlertDialogTitle>
          <AlertDialogDescription className="[overflow-wrap:anywhere]">
            {requestedBy(deletions)} requested {deletions.length === 1 ? "this" : "these"}.{" "}
            {count
              ? "This permanently removes the environments, containers, storage and recovery copies. Status is shown as of each request."
              : "Nothing can be deleted from here."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div
          role="group"
          aria-label="Requested deletions"
          // Focusable, so the keyboard can scroll a long list.
          tabIndex={0}
          className="flex min-h-24 flex-1 flex-col gap-3 overflow-y-auto rounded-lg text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          {oneReason && (
            <p className="text-muted-foreground [overflow-wrap:anywhere]">“{reasons[0]}”</p>
          )}
          {rows.length > 0 && (
            <DeletionList rows={rows} label="Environments to delete" showReasons={!oneReason} />
          )}
          {blocked.length > 0 && (
            <section aria-label="Cannot be approved here" className="space-y-2">
              {count > 0 && (
                <h3 className="font-medium">
                  Cannot be approved here. These stay until you reject them.
                </h3>
              )}
              {blocked.map(({ request, reason, rows: blockedRows, listed }) => (
                <div
                  key={actionKey(request)}
                  data-testid="blocked-deletion"
                  className="space-y-2 rounded-lg border border-divider p-3"
                >
                  <p className="text-destructive [overflow-wrap:anywhere]">{reason}</p>
                  {request.reason && (
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      “{request.reason}”
                    </p>
                  )}
                  {blockedRows.length > 0 && (
                    <DeletionList
                      rows={blockedRows.map(({ skipped: _skipped, ...row }) => row)}
                      label="Environments that cannot be deleted here"
                      showReasons={false}
                    />
                  )}
                  {listed.length > 0 && (
                    <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                      {blockedRows.length ? "It also names" : "It names"}{" "}
                      {listed.map((row) => `“${row.name}” (${row.nodeName})`).join(", ")}, listed
                      above.
                    </p>
                  )}
                  {deletions.length > 1 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={(event) => {
                        if (event.detail < 2) void rejectAll([request], dismiss);
                      }}
                    >
                      Reject this request
                    </Button>
                  )}
                </div>
              ))}
            </section>
          )}
        </div>
        <div className="shrink-0 space-y-2">
          {count > 0 && (
            <div className="flex items-center gap-2">
              <Checkbox
                id="confirm-deletions"
                checked={ticked}
                onCheckedChange={(checked) => {
                  setConfirmed(
                    checked === true
                      ? new Map(
                          deletions.map((entry) => [actionKey(entry), approvable.includes(entry)]),
                        )
                      : null,
                  );
                  setJoined(false);
                }}
              />
              <Label htmlFor="confirm-deletions">I confirm {these}</Label>
            </div>
          )}
          <p role="status" className="text-xs text-amber-700 empty:hidden dark:text-amber-300">
            {joined &&
              "The list has changed since you ticked the box. Check it, then tick the box again."}
          </p>
          <p className="text-xs text-muted-foreground">
            Cancel deletes nothing and rejects{" "}
            {deletions.length === 1 ? "the request" : `all ${deletions.length} requests`}.
          </p>
        </div>
        <AlertDialogFooter className="shrink-0">
          <AlertDialogCancel onClick={once(() => void rejectAll(deletions, dismiss))}>
            Cancel
          </AlertDialogCancel>
          {count > 0 && (
            <Button type="button" variant="destructive" disabled={!ticked} onClick={approve}>
              Delete {plural(count, "environment")}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

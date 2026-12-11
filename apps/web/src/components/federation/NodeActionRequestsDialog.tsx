import { useCallback, useEffect, useRef, useState } from "react";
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
import {
  listNodeActionRequests,
  resolveNodeActionRequest,
  type NodeActionRequestView,
} from "@/lib/portal/portal-store";
import { commandScopeListenAuthoritative } from "@/lib/portal/command-scope";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import { useFederationScope, usePortalSelfId } from "./FederationProvider";
import { RootChangesApprovalDialog } from "./RootChangesApprovalDialog";
import { AgentsMdApprovalDialog } from "./AgentsMdApprovalDialog";
import { WorkerQuestionApprovalDialog } from "./WorkerQuestionApprovalDialog";
import { ProjectHomeMessageApprovalDialog } from "./ProjectHomeMessageApprovalDialog";

export const NODE_ACTION_REQUESTS_CHANGED_EVENT = "node-action-requests-changed";

function targetLabel(request: NodeActionRequestView): string {
  return request.targets
    .map((target) =>
      request.kind === "delete-environment"
        ? `“${target.environmentName ?? target.environmentId}” on ${target.nodeName}`
        : request.kind === "create-project"
          ? `${target.projectName ?? target.gitRemote ?? "a project"} to ${target.nodeName}${target.location ? ` at ${target.location}` : ""}`
          : request.kind === "apply-root-changes"
            ? `uncommitted changes to “${target.environmentName ?? target.environmentId}”`
            : request.kind === "update-agents-md"
              ? `the ## Orkestrator section of AGENTS.md on ${target.nodeName}`
              : request.kind === "switch-agent-account"
                ? `the active ${target.platform === "codex" ? "Codex" : "Claude"} account on ${target.nodeName} to “${target.accountLabel ?? target.accountId}”`
                : request.kind === "answer-worker-question"
                  ? `the question “${target.environmentName ?? target.environmentId}” is waiting on`
                  : request.kind === "message-project-home"
                    ? `a message to the project home “${target.environmentName ?? target.environmentId}”`
                    : `${(target.files ?? []).join(", ")}${target.keys?.length ? ` (${target.keys.join(", ")})` : ""} on ${target.nodeName}`,
    )
    .join(", ");
}

const TITLES: Record<NodeActionRequestView["kind"], string> = {
  "delete-environment": "Delete",
  "create-project": "Copy",
  "update-project-files": "Update project files",
  "reveal-env-value": "Show a value in plain text",
  "apply-root-changes": "Apply",
  "update-agents-md": "Update",
  "switch-agent-account": "Switch",
  "answer-worker-question": "Answer",
  "message-project-home": "Send",
};

/**
 * A coordinator asked for something only the user may do (delete an
 * environment, create a project on a node, push project files, show a
 * secret value, copy the checkout's uncommitted changes into a worker, save
 * decisions to the project's AGENTS.md through a pull request, switch the
 * active provider account on a machine, answer a question a worker waits on,
 * message the project home).
 * Nothing happens until the user approves here; the dialog names every node
 * and environment involved.
 */
export function NodeActionRequestsDialog() {
  const { kind } = useFederationScope();
  const selfId = usePortalSelfId();
  const copyRequest = useProjectCopyStore((state) => state.request);
  const openCopy = useProjectCopyStore((state) => state.open);
  const [pending, setPending] = useState<NodeActionRequestView[]>([]);
  // Requests the user has already answered here. The dialog closes on the
  // click: an approved deletion can take minutes, and the user should not be
  // locked out of the app while it runs. A toast follows the work instead.
  const [decided, setDecided] = useState<ReadonlySet<string>>(() => new Set());

  const revision = useRef(0);
  const refresh = useCallback(() => {
    const request = ++revision.current;
    void listNodeActionRequests()
      .then((value) => {
        if (revision.current !== request) return;
        setPending(value);
        // Forget answers the backend no longer lists as pending, so the set
        // stays as small as the pending list.
        setDecided((current) => {
          if (current.size === 0) return current;
          const listed = new Set(value.map((entry) => entry.requestId));
          const kept = new Set([...current].filter((id) => listed.has(id)));
          return kept.size === current.size ? current : kept;
        });
      })
      .catch(() => undefined);
  }, []);

  useEffect(() => {
    if (kind === "none") return;
    let stop: (() => void) | null = null;
    let active = true;
    void commandScopeListenAuthoritative(NODE_ACTION_REQUESTS_CHANGED_EVENT, refresh, {
      onResync: refresh,
      resyncOnSubscribe: true,
    }).then((unlisten) => {
      if (active) stop = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      stop?.();
    };
  }, [kind, refresh]);

  const request = pending.find((entry) => !decided.has(entry.requestId));
  if (!request) return null;
  // A copy request is reviewed in the copy dialog, where the user settles
  // the location and files before approving.
  if (copyRequest?.actionRequestId === request.requestId) return null;
  // The user picks which changed files go to the worker in their own dialog.
  if (request.kind === "apply-root-changes")
    return (
      <RootChangesApprovalDialog key={request.requestId} request={request} onSettled={refresh} />
    );
  // The user reviews the section diff and may edit the entries in their own dialog.
  if (request.kind === "update-agents-md")
    return <AgentsMdApprovalDialog key={request.requestId} request={request} onSettled={refresh} />;
  // The user reviews, may edit, and confirms the coordinator's proposed answer.
  if (request.kind === "answer-worker-question")
    return (
      <WorkerQuestionApprovalDialog key={request.requestId} request={request} onSettled={refresh} />
    );
  // The user reads the message and the coordinator's reason before sending it.
  if (request.kind === "message-project-home")
    return (
      <ProjectHomeMessageApprovalDialog
        key={request.requestId}
        request={request}
        onSettled={refresh}
      />
    );
  const label = targetLabel(request);
  const reviewCopy =
    request.kind === "create-project" && request.requestedBy && selfId
      ? () =>
          openCopy({
            source: { nodeId: selfId!, projectId: request.requestedBy!.projectId },
            targetNodeId: request.targets[0]?.nodeId,
            ...(request.targets[0]?.location ? { location: request.targets[0].location } : {}),
            paths: request.targets[0]?.files ?? [],
            actionRequestId: request.requestId,
            ...(request.reason ? { reason: request.reason } : {}),
          })
      : null;

  const decide = async (decision: "approve" | "reject") => {
    const settled = request;
    setDecided((current) => new Set(current).add(settled.requestId));
    const progress =
      decision === "approve"
        ? toast.loading(
            settled.kind === "delete-environment"
              ? `Deleting ${label}…`
              : `${TITLES[settled.kind]} ${label}…`,
          )
        : undefined;
    const options = progress === undefined ? undefined : { id: progress };
    try {
      const resolved = await resolveNodeActionRequest(settled.requestId, decision);
      if (decision === "approve") {
        if (resolved.state === "executed")
          toast.success(resolved.result?.message ?? "Done.", options);
        else
          toast.warning(`${TITLES[settled.kind]}: ${resolved.state}`, {
            ...options,
            description: resolved.result?.message,
          });
      }
    } catch (error) {
      // The request may still be pending: show it again so the user can retry.
      setDecided((current) => {
        const next = new Set(current);
        next.delete(settled.requestId);
        return next;
      });
      toast.error("Could not resolve the request", {
        ...options,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      refresh();
    }
  };

  return (
    <AlertDialog key={request.requestId} open>
      <AlertDialogContent data-testid="node-action-request">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {TITLES[request.kind]} {label}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            The project Coordinator asked for this. Nothing happens unless you approve it.
            {request.reason ? ` Its reason: “${request.reason}”` : ""}
            {request.askedBecause ? ` You are asked because: ${request.askedBecause}` : ""}
            {request.kind === "delete-environment"
              ? " Deleting removes the environment, its container, storage and recovery copies on that node. It cannot be undone."
              : request.kind === "switch-agent-account"
                ? " New turns of every session of that provider on that machine run on, and are billed to, this account; a turn already running finishes on the current one. You can switch back in Settings."
                : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => void decide("reject")}>Reject</AlertDialogCancel>
          {reviewCopy ? (
            <Button type="button" onClick={reviewCopy}>
              Review and copy…
            </Button>
          ) : (
            <Button
              type="button"
              variant={request.kind === "delete-environment" ? "destructive" : "default"}
              onClick={() => void decide("approve")}
            >
              {request.kind === "delete-environment"
                ? `Delete on ${request.targets.map((target) => target.nodeName).join(", ")}`
                : "Approve"}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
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
import {
  listNodeActionRequests,
  resolveNodeActionRequest,
  type NodeActionRequestView,
} from "@/lib/portal/portal-store";
import { commandScopeListenAuthoritative } from "@/lib/portal/command-scope";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import { useFederationScope, usePortalSelfId } from "./FederationProvider";

export const NODE_ACTION_REQUESTS_CHANGED_EVENT = "node-action-requests-changed";

// Each kind's own review dialog shows only while such a request is pending,
// so it and its protocol module load then, not at startup
// (startup-closure.test.ts).
const RootChangesApprovalDialog = lazy(() =>
  import("./RootChangesApprovalDialog").then((module) => ({
    default: module.RootChangesApprovalDialog,
  })),
);
const AgentsMdApprovalDialog = lazy(() =>
  import("./AgentsMdApprovalDialog").then((module) => ({
    default: module.AgentsMdApprovalDialog,
  })),
);
const WorkerQuestionApprovalDialog = lazy(() =>
  import("./WorkerQuestionApprovalDialog").then((module) => ({
    default: module.WorkerQuestionApprovalDialog,
  })),
);
const ProjectHomeMessageApprovalDialog = lazy(() =>
  import("./ProjectHomeMessageApprovalDialog").then((module) => ({
    default: module.ProjectHomeMessageApprovalDialog,
  })),
);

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

interface RequestQueue {
  pending: NodeActionRequestView[];
  // A failed answer may be retried after a read started at this revision or later.
  answered: ReadonlyMap<string, number | null>;
  deletionConfirmation: "required" | "confirmed" | null;
}

function updatePending(queue: RequestQueue, pending: NodeActionRequestView[]): RequestQueue {
  const previous = queue.pending[0];
  const current = pending.find((entry) => entry.requestId === previous?.requestId);
  // An earlier request returning for retry must not replace an open editor.
  if (current && current !== pending[0]) {
    pending = [current, ...pending.filter((entry) => entry !== current)];
  }
  const next = pending[0];
  // A follow-on deletion needs its own confirmation before Delete is enabled.
  return {
    ...queue,
    pending,
    deletionConfirmation: current
      ? queue.deletionConfirmation
      : next?.kind === "delete-environment" && (previous || queue.answered.size > 0)
        ? "required"
        : null,
  };
}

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
  const [queue, setQueue] = useState<RequestQueue>(() => ({
    pending: [],
    answered: new Map(),
    deletionConfirmation: null,
  }));

  const revision = useRef(0);
  const readPending = useCallback((failedId?: string) => {
    const request = ++revision.current;
    if (failedId) {
      setQueue((current) => ({
        ...current,
        answered: new Map(current.answered).set(failedId, request),
      }));
    }
    void listNodeActionRequests()
      .then((value) => {
        if (revision.current !== request) return;
        setQueue((current) => {
          const answered = new Map<string, number | null>();
          const pending = value.filter(({ requestId }) => {
            const retryFrom = current.answered.get(requestId);
            if (retryFrom === undefined || (retryFrom !== null && request >= retryFrom)) {
              return true;
            }
            answered.set(requestId, retryFrom);
            return false;
          });
          return { ...updatePending(current, pending), answered };
        });
      })
      .catch(() => undefined);
  }, []);
  const refresh = useCallback(() => readPending(), [readPending]);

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

  const request = queue.pending[0];
  if (!request) return null;
  // A copy request is reviewed in the copy dialog, where the user settles
  // the location and files before approving.
  if (copyRequest?.actionRequestId === request.requestId) return null;
  // The user picks which changed files go to the worker in their own dialog.
  if (request.kind === "apply-root-changes")
    return (
      <Suspense fallback={null}>
        <RootChangesApprovalDialog key={request.requestId} request={request} onSettled={refresh} />
      </Suspense>
    );
  // The user reviews the section diff and may edit the entries in their own dialog.
  if (request.kind === "update-agents-md")
    return (
      <Suspense fallback={null}>
        <AgentsMdApprovalDialog key={request.requestId} request={request} onSettled={refresh} />
      </Suspense>
    );
  // The user reviews, may edit, and confirms the coordinator's proposed answer.
  if (request.kind === "answer-worker-question")
    return (
      <Suspense fallback={null}>
        <WorkerQuestionApprovalDialog
          key={request.requestId}
          request={request}
          onSettled={refresh}
        />
      </Suspense>
    );
  // The user reads the message and the coordinator's reason before sending it.
  if (request.kind === "message-project-home")
    return (
      <Suspense fallback={null}>
        <ProjectHomeMessageApprovalDialog
          key={request.requestId}
          request={request}
          onSettled={refresh}
        />
      </Suspense>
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
    if (decision === "approve" && queue.deletionConfirmation === "required") return;
    setQueue((current) =>
      updatePending(
        { ...current, answered: new Map(current.answered).set(settled.requestId, null) },
        current.pending.filter((entry) => entry.requestId !== settled.requestId),
      ),
    );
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
      refresh();
    } catch (error) {
      toast.error("Could not resolve the request", {
        ...options,
        description: error instanceof Error ? error.message : String(error),
      });
      // A lost reply can mean the backend accepted the decision. Wait for a
      // fresh pending list before offering the request again.
      readPending(settled.requestId);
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
        {queue.deletionConfirmation !== null && (
          <div className="flex items-center gap-2">
            <Checkbox
              id="confirm-queued-deletion"
              checked={queue.deletionConfirmation === "confirmed"}
              onCheckedChange={(checked) => {
                setQueue((current) => {
                  if (current.pending[0]?.requestId !== request.requestId) return current;
                  return {
                    ...current,
                    deletionConfirmation: checked === true ? "confirmed" : "required",
                  };
                });
              }}
            />
            <Label htmlFor="confirm-queued-deletion">I confirm this deletion</Label>
          </div>
        )}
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
              disabled={queue.deletionConfirmation === "required"}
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

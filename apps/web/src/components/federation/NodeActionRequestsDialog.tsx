import { createElement, useEffect, useRef, useState, type ComponentType } from "react";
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
import { LazyLoadBoundary, type LazyLoadErrorDetails } from "@/components/LazyLoadBoundary";
import { lazyWithPreload, type PreloadableLazy } from "@/components/lazy-with-preload";
import { resolveNodeActionRequest, type NodeActionRequestView } from "@/lib/portal/portal-store";
import { actionKey } from "@/lib/portal/action-request-key";
import { approvalRequestsUnavailable } from "@/lib/portal/approval-requests-unavailable";
import type {
  ActionQueueSnapshot,
  ActionRequestDecision,
  ActionRequestNotice,
  ActionRequestWatcher,
} from "@/lib/portal/action-requests";
import { useProjectCopyStore } from "@/stores/projectCopyStore";
import { useFederationScope, usePortalSelfId } from "./FederationProvider";

export { NODE_ACTION_REQUESTS_CHANGED_EVENT } from "@/lib/portal/action-request-key";

type RequestKind = NodeActionRequestView["kind"];
type DeletionKind = "delete-environment" | "delete-environments";
type EditorProps = {
  request: NodeActionRequestView;
  onSettled: () => void;
  /** Every pending deletion: they share one review, whatever their order. */
  deletions: NodeActionRequestView[];
  dismiss: (request: NodeActionRequestView) => ActionRequestDecision | undefined;
};
type EditorKind =
  | "delete-environments"
  | "apply-root-changes"
  | "update-agents-md"
  | "answer-worker-question"
  | "message-project-home"
  | "restart-machines";

// Listen at startup, but load an editor only when it has a request to show.
// The small ones share a chunk (`action-request-editors.ts`).
const EDITOR_LOADERS: Record<EditorKind, () => Promise<ComponentType<EditorProps>>> = {
  "delete-environments": async () =>
    (await import("./action-request-editors")).DeletionRequestsDialog,
  "apply-root-changes": async () =>
    (await import("./action-request-editors")).RootChangesApprovalDialog,
  "update-agents-md": async () => (await import("./AgentsMdApprovalDialog")).AgentsMdApprovalDialog,
  "answer-worker-question": async () =>
    (await import("./action-request-editors")).WorkerQuestionApprovalDialog,
  "message-project-home": async () =>
    (await import("./action-request-editors")).ProjectHomeMessageApprovalDialog,
  "restart-machines": async () =>
    (await import("./action-request-editors")).MachineRestartApprovalDialog,
};

const editors = new Map<EditorKind, PreloadableLazy<ComponentType<EditorProps>>>();
let loaderOverrides: Partial<typeof EDITOR_LOADERS> = {};

function isDeletion(kind: RequestKind | undefined): kind is DeletionKind {
  return kind === "delete-environment" || kind === "delete-environments";
}

/** The editor that reviews a kind, if it has its own; both deletion kinds share one. */
function editorKind(kind: RequestKind): EditorKind | null {
  if (isDeletion(kind)) return "delete-environments";
  return Object.hasOwn(EDITOR_LOADERS, kind) ? (kind as EditorKind) : null;
}

/**
 * The editor for a kind. React caches a failed load on its lazy type, so a
 * retry after a failure (`fresh`) builds a new type that fetches again.
 */
function editorFor(kind: EditorKind, fresh = false) {
  let editor = editors.get(kind);
  if (!editor || fresh) {
    editor = lazyWithPreload(loaderOverrides[kind] ?? EDITOR_LOADERS[kind]);
    editors.set(kind, editor);
  }
  return editor;
}

/** The current editor type for a kind; a retry after a failed load swaps it. */
function ActionRequestEditor({ kind, ...props }: EditorProps & { kind: EditorKind }) {
  return createElement(editorFor(kind), props);
}

/** Test seam: forget the loaded editors; `loaders` replaces some until the next reset. */
export function resetActionRequestEditorsForTests(loaders: Partial<typeof EDITOR_LOADERS> = {}) {
  editors.clear();
  loaderOverrides = loaders;
}

function targetLabel(request: NodeActionRequestView): string {
  return request.targets
    .map((target) =>
      request.kind === "create-project"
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
                  : request.kind === "restart-machines"
                    ? target.nodeName
                    : `${(target.files ?? []).join(", ")}${target.keys?.length ? ` (${target.keys.join(", ")})` : ""} on ${target.nodeName}`,
    )
    .join(", ");
}

const TITLES: Record<Exclude<RequestKind, DeletionKind>, string> = {
  "create-project": "Copy",
  "update-project-files": "Update project files",
  "reveal-env-value": "Show a value in plain text",
  "apply-root-changes": "Apply",
  "update-agents-md": "Update",
  "switch-agent-account": "Switch",
  "answer-worker-question": "Answer",
  "message-project-home": "Send",
  "restart-machines": "Restart Orkestrator on",
};

function updatePending(
  queue: ActionQueueSnapshot,
  snapshot: ActionQueueSnapshot,
): ActionQueueSnapshot {
  const { pending } = snapshot;
  const previous = queue.pending[0];
  // An earlier request returning for retry must not replace an open editor.
  // The deletion review stays open while any deletion is left in it.
  const current =
    previous &&
    (pending.find((entry) => actionKey(entry) === actionKey(previous)) ??
      (isDeletion(previous.kind) ? pending.find((entry) => isDeletion(entry.kind)) : undefined));
  if (!current || current === pending[0]) return snapshot;
  return { ...snapshot, pending: [current, ...pending.filter((entry) => entry !== current)] };
}

function noticeText(notice: ActionRequestNotice): { title: string; description: string } {
  const who = `The Coordinator${notice.ownerName ? ` on ${notice.ownerName}` : ""}`;
  return notice.problem === "unsupported"
    ? {
        title: "A coordinator request needs a newer Orkestrator",
        description: `${who} asked for something this version cannot review${notice.kind ? ` (${notice.kind})` : ""}. Update Orkestrator here to review it. Nothing happens unless someone approves it.`,
      }
    : {
        title: "A coordinator request could not be read",
        description: `${who} sent a request this window cannot display safely, so it cannot be approved here. Nothing happens unless someone approves it.`,
      };
}

/** An editor's code failed to load: the request stays pending, the shell stays usable. */
function EditorLoadFailed({
  request,
  details,
  onRetry,
  onReject,
}: {
  request: NodeActionRequestView;
  details: LazyLoadErrorDetails;
  onRetry: () => void;
  onReject: () => void;
}) {
  return (
    <AlertDialog open>
      <AlertDialogContent data-testid="node-action-request-load-failed">
        <AlertDialogHeader>
          <AlertDialogTitle>This review could not load</AlertDialogTitle>
          <AlertDialogDescription>
            The Coordinator{request.ownerName ? ` on ${request.ownerName}` : ""} is waiting for a
            decision, but the review could not be opened.{" "}
            {details.isModuleLoadError
              ? "Retry, or reload the application to fetch a fresh copy."
              : "Retry, or reload the application if it fails again."}{" "}
            The request stays pending until you decide.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onReject}>Reject</AlertDialogCancel>
          <Button type="button" variant="outline" onClick={details.onReload}>
            Reload application
          </Button>
          <Button type="button" onClick={onRetry}>
            Retry
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * A coordinator asked for something only the user may do (delete an
 * environment, create a project on a node, push project files, show a
 * secret value, copy the checkout's uncommitted changes into a worker, save
 * decisions to the project's AGENTS.md through a pull request, switch the
 * active provider account on a machine, answer a question a worker waits on,
 * message the project home, restart machines while work runs there). Pending deletions share one review
 * (`DeletionRequestsDialog`); every other request has its own.
 * Nothing happens until the user approves here; the dialog names every node
 * and environment involved.
 */
export function NodeActionRequestsDialog() {
  const { kind, boundMachine } = useFederationScope();
  const selfId = usePortalSelfId();
  const copyRequest = useProjectCopyStore((state) => state.request);
  const openCopy = useProjectCopyStore((state) => state.open);
  const [queue, setQueue] = useState<ActionQueueSnapshot>(() => ({
    pending: [],
    answering: new Set(),
    notices: [],
  }));
  const [, setEditorGeneration] = useState(0);

  const watcher = useRef<ActionRequestWatcher | null>(null);
  useEffect(() => {
    if (kind === "none") return;
    let stopped = false;
    let subscription: ActionRequestWatcher | null = null;
    // The watcher and its row parsers load after first paint
    // (startup-closure.test.ts); pending requests are read when it starts.
    void import("@/lib/portal/action-requests").then(
      ({ watchActionRequests }) => {
        if (stopped) return;
        subscription = watchActionRequests((snapshot) => {
          setQueue((current) => updatePending(current, snapshot));
        });
        watcher.current = subscription;
      },
      () => {
        if (!stopped) approvalRequestsUnavailable();
      },
    );
    return () => {
      stopped = true;
      watcher.current = null;
      subscription?.stop();
    };
  }, [kind]);

  // A request this window cannot review is announced once, never offered.
  const announced = useRef(new Set<string>());
  useEffect(() => {
    for (const notice of queue.notices) {
      const id = `node-action-notice:${actionKey(notice)}`;
      if (announced.current.has(id)) continue;
      announced.current.add(id);
      const text = noticeText(notice);
      toast.warning(text.title, { id, description: text.description, duration: Infinity });
    }
  }, [queue.notices]);

  // Fetch an editor's code as soon as a request of its kind arrives.
  useEffect(() => {
    for (const entry of queue.pending) {
      const editor = editorKind(entry.kind);
      if (editor)
        void editorFor(editor)
          .preload()
          .catch(() => undefined);
    }
  }, [queue.pending]);

  const first = queue.pending[0];
  const copyKey = copyRequest?.actionRequestId
    ? actionKey({ owner: copyRequest.owner, requestId: copyRequest.actionRequestId })
    : null;
  const reviewingCopy = copyKey !== null && !!first && actionKey(first) === copyKey;
  const answeringCopy = copyKey !== null && queue.answering.has(copyKey);
  // Settled only when the owner's own list dropped it: not while this window
  // decides it, and not while the owner is disconnected (its rows are kept).
  const copySettled =
    copyKey !== null &&
    !answeringCopy &&
    !queue.pending.some((entry) => actionKey(entry) === copyKey);
  useEffect(() => {
    if (copyRequest?.actionRequestId && !!copyRequest.settled !== copySettled) {
      openCopy({ ...copyRequest, settled: copySettled });
    }
  }, [copyRequest, copySettled, openCopy]);

  if (!first || reviewingCopy || answeringCopy) return null;
  const withOwner = (entry: NodeActionRequestView): NodeActionRequestView => ({
    ...entry,
    ownerName: entry.ownerName ?? boundMachine?.name,
  });
  const request = withOwner(first);
  const key = actionKey(request);
  const refresh = () => watcher.current?.refresh(request);
  // The copy review decides in its own dialog; the queue still tracks it.
  const beginDecision = (target: NodeActionRequestView) => {
    const handle = watcher.current?.dismiss(target);
    return () => (handle ? handle.finish() : watcher.current?.refresh(target));
  };
  // The owner cannot carry out an approval (it no longer reaches a target):
  // only a rejection is offered, and the request stays pending until then.
  const blocked = request.approvalUnavailable;
  const label = targetLabel(request);
  const canReviewCopy =
    !blocked && request.kind === "create-project" && !!request.requestedBy && !!selfId;
  const reviewCopy = () =>
    openCopy({
      owner: request.owner,
      source: { nodeId: request.owner ?? selfId!, projectId: request.requestedBy!.projectId },
      targetNodeId: request.targets[0]?.nodeId,
      ...(request.targets[0]?.location ? { location: request.targets[0].location } : {}),
      paths: request.targets[0]?.files ?? [],
      actionRequestId: request.requestId,
      ...(request.reason ? { reason: request.reason } : {}),
      beginDecision: () => beginDecision(request),
    });

  const title = isDeletion(request.kind) ? "Delete" : TITLES[request.kind];
  const decide = async (decision: "approve" | "reject") => {
    const settled = request;
    if (decision === "approve" && settled.approvalUnavailable) return;
    const decisionHandle = watcher.current?.dismiss(settled);
    if (!decisionHandle) return;
    const progress = decision === "approve" ? toast.loading(`${title} ${label}…`) : undefined;
    const options = progress === undefined ? undefined : { id: progress };
    try {
      const resolved = await resolveNodeActionRequest(
        settled.requestId,
        decision,
        undefined,
        settled.owner,
      );
      if (decision === "approve") {
        if (resolved.state === "executed")
          toast.success(resolved.result?.message ?? "Done.", options);
        else
          toast.warning(`${title}: ${resolved.state}`, {
            ...options,
            description: resolved.result?.message,
          });
      }
    } catch (error) {
      toast.error("Could not resolve the request", {
        ...options,
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      decisionHandle.finish();
    }
  };

  const editor = editorKind(request.kind);
  // The deletion review lists a request that cannot be approved apart from the rest.
  if (editor && (!blocked || isDeletion(request.kind))) {
    return (
      <LazyLoadBoundary
        key={isDeletion(request.kind) ? "deletions" : key}
        renderError={(details) => (
          <EditorLoadFailed
            request={request}
            details={details}
            onReject={() => void decide("reject")}
            onRetry={() => {
              editorFor(editor, true);
              setEditorGeneration((generation) => generation + 1);
              details.onRetry();
            }}
          />
        )}
      >
        <ActionRequestEditor
          kind={editor}
          request={request}
          onSettled={refresh}
          deletions={queue.pending.filter((entry) => isDeletion(entry.kind)).map(withOwner)}
          dismiss={(entry) => watcher.current?.dismiss(entry)}
        />
      </LazyLoadBoundary>
    );
  }

  return (
    <AlertDialog key={key} open>
      <AlertDialogContent data-testid="node-action-request">
        <AlertDialogHeader>
          <AlertDialogTitle>
            {title} {label}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            The project Coordinator{request.ownerName ? ` on ${request.ownerName}` : ""} asked for
            this. Nothing happens unless you approve it.
            {request.reason ? ` Its reason: “${request.reason}”` : ""}
            {request.askedBecause ? ` You are asked because: ${request.askedBecause}` : ""}
            {request.kind === "switch-agent-account"
              ? " New turns of every session of that provider on that machine run on, and are billed to, this account; a turn already running finishes on the current one. You can switch back in Settings."
              : ""}
            {blocked ? ` It cannot be approved here: ${blocked}` : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => void decide("reject")}>Reject</AlertDialogCancel>
          {canReviewCopy ? (
            <Button type="button" onClick={reviewCopy}>
              Review and copy…
            </Button>
          ) : (
            <Button type="button" disabled={!!blocked} onClick={() => void decide("approve")}>
              Approve
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

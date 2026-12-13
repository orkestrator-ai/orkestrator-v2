import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useEffect, useEffectEvent, useState } from "react";
import type { ProjectRemovalSnapshot } from "@orkestrator/protocol/contract/domains/projects";
import { incompatibility } from "@orkestrator/protocol/contract/errors";
import { Skeleton } from "@/components/ui/skeleton";
import { backendForScope } from "@/lib/backend/scope-backend";
import { useNodeScope } from "@/lib/node-scope/providers";
import { drainProjectHomeEnsures } from "@/lib/project-home-ensures";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { createUuid } from "@/lib/uuid";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  projectName: string;
}

export function DeleteProjectDialog(props: Props) {
  return props.open ? <Removal key={props.projectId} {...props} /> : null;
}

function Removal({ onOpenChange, projectName, projectId }: Props) {
  const scope = useNodeScope();
  const api = backendForScope(scope);
  const [snapshot, setSnapshot] = useState<ProjectRemovalSnapshot>();
  const [error, setError] = useState(false);
  // The node predates backend-owned removal (projects domain v1). Removal
  // fails closed there: the window never runs the deletion loop itself.
  const [outdated, setOutdated] = useState(false);
  const [lookup, setLookup] = useState<{ requestId?: string; installationId?: string }>({});
  const [submitting, setSubmitting] = useState(false);
  const close = useEffectEvent(() => onOpenChange(false));
  const operation = snapshot?.operation;
  const review = snapshot?.review;
  const running = operation?.actions.includes("refresh");
  const busy = submitting || running;
  const failed = operation?.actions.includes("review");

  useEffect(() => {
    const store = scope.store(projectStore);
    if (!busy) return;
    store.getState().setDeleting(projectId, true);
    return () => store.getState().setDeleting(projectId, false);
  }, [scope, projectId, busy]);

  // Only the observer is scoped to this dialog. Reopening discovers the
  // latest operation even when no acknowledgement reached this window.
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const next = await api.getProjectRemoval(projectId, lookup.requestId);
        if (stopped || scope.disposed) return;
        if (
          (lookup.installationId && lookup.installationId !== next.installationId) ||
          (lookup.requestId && !next.operation)
        ) {
          setError(true);
          return;
        }
        setError(false);
        setSnapshot(next);
        if (next.operation?.actions.includes("refresh")) {
          timer = setTimeout(() => void read(), 1000);
        } else if (!next.review) {
          const ui = scope.store(uiStore).getState();
          if (ui.selectedProjectId === projectId) ui.selectProject(null);
          scope.store(projectStore).getState().removeProject(projectId);
          close();
        }
      } catch (cause) {
        if (stopped) return;
        if (incompatibility(cause, "get_project_removal")) setOutdated(true);
        else setError(true);
      }
    }
    void drainProjectHomeEnsures(projectId, scope).then(() => {
      if (!stopped) void read();
    });
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [api, lookup, projectId, scope]);

  async function confirm(event: React.MouseEvent) {
    event.preventDefault();
    if (error) {
      setSnapshot(undefined);
      setError(false);
      setLookup({});
      return;
    }
    if (!snapshot || !review || busy) return;
    // randomUUID is missing outside secure contexts (plain-HTTP private networks).
    const requestId = createUuid();
    setSubmitting(true);
    try {
      await api.startProjectRemoval(projectId, requestId, review.namespace, review.token);
    } catch {
      // An ambiguous transport failure is resolved by reading the same key.
    } finally {
      setSnapshot(undefined);
      setLookup({ requestId, installationId: snapshot.installationId });
      setSubmitting(false);
    }
  }

  return (
    <AlertDialog open onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{busy ? "Removing project" : "Delete project"}</AlertDialogTitle>
          <AlertDialogDescription asChild>
            <div>
              {busy ? (
                <strong>{projectName}</strong>
              ) : (
                <>
                  Are you sure you want to remove <strong>{projectName}</strong> from your projects?
                  <span className="block mt-2">
                    Its tickets and their images, project notes and feature plans on this machine
                    are deleted too. This cannot be undone. The checkout on disk is kept.
                  </span>
                </>
              )}
              {outdated ? (
                <span role="alert" className="block mt-2 text-destructive">
                  This machine runs an older version of Orkestrator that cannot remove projects from
                  here. Update Orkestrator on that machine, then try again.
                </span>
              ) : error ? (
                <span role="alert" className="block mt-2 text-destructive">
                  Could not confirm the removal status. Refresh to check for changes before trying
                  again.
                </span>
              ) : !snapshot ? (
                <span role="status" aria-label="Checking project">
                  <Skeleton className="mt-2 h-5 w-3/4" />
                </span>
              ) : (
                <>
                  {running && operation && (
                    <span role="status" className="block mt-2">
                      {operation.stage === "cleanup"
                        ? "Cleaning up project records."
                        : `${operation.deleted} of ${operation.total} environments removed.`}{" "}
                      You can close this window while removal continues.
                    </span>
                  )}
                  {failed && operation && (
                    <span role="alert" className="block mt-2 wrap-anywhere text-destructive">
                      {operation.state === "interrupted"
                        ? "Removal was interrupted."
                        : "Removal incomplete."}{" "}
                      The project was kept. {operation.deleted} removed, {operation.failed} failed.
                      {operation.results
                        .filter((row) => row.state !== "deleted")
                        .map((row) => (
                          <span key={row.environmentId} className="block">
                            {row.environmentId} ({row.state})
                          </span>
                        ))}
                      {operation.omitted > 0 && ` ${operation.omitted} results omitted.`} Review the
                      remaining environments before retrying.
                    </span>
                  )}
                  {review && review.count > 0 && (
                    <span className="block mt-2 text-orange-500">
                      Warning: This project has {review.count} environment
                      {review.count !== 1 && "s"} that will also be deleted.
                      {review.home && " This includes the project home."}
                    </span>
                  )}
                </>
              )}
            </div>
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{busy ? "Close" : "Cancel"}</AlertDialogCancel>
          {!outdated && (!busy || error) && (
            <AlertDialogAction
              disabled={!error && !review}
              onClick={confirm}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {error ? "Refresh" : "Delete"}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

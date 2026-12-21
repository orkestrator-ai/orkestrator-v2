import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import { useEffect, useState, useEffectEvent } from "react";
import type { NodeView, WorkerGitHubAccess } from "@orkestrator/protocol/command-nodes";
import { WorkerGitHubForm, syncMessage } from "@/components/settings/machines/WorkerGitHubSection";
import { getCopyTargetNode } from "@/lib/portal/project-copy";
import { Button } from "@/components/ui/button";

/**
 * A portable worker can clone a private GitHub repository only once a trust
 * grant exists and has synced to it. Anything else (no grant, or a saved grant
 * whose sync is pending, failed or unavailable) goes through this step first.
 */
export function needsGitHubAccess(node: NodeView): boolean {
  return !node.workerGitHub || node.workerGitHubSync !== "synced";
}

function samePolicy(view: NodeView | undefined, expected: WorkerGitHubAccess | undefined) {
  return Boolean(
    view?.workerGitHub &&
    (!expected ||
      (view.workerGitHub.source === expected.source &&
        view.workerGitHub.containers === expected.containers)),
  );
}

export function ProjectCopyGitHub({
  worker,
  onCopy,
  onSettings,
}: {
  worker: NodeView;
  onCopy: (trusted: boolean) => void;
  onSettings: () => void;
}) {
  // A grant saved earlier (a reopened dialog, a retry) resumes its wait; it is
  // never written again just to restart it.
  const [saved, setSaved] = useState<NodeView | null>(worker.workerGitHub ? worker : null);
  const [changed, setChanged] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const accept = (view: NodeView | undefined, expected = saved?.workerGitHub) => {
    // A synced removal is not a grant. A concurrent edit must not resume this copy.
    if (!view?.portableWorker || view.nodeId !== worker.nodeId || !samePolicy(view, expected)) {
      setChanged(true);
      return;
    }
    if (view.workerGitHubSync === "synced") onCopy(true);
    else setSaved(view);
  };

  /**
   * Before writing again after a failed or unavailable sync, re-read the
   * policy: Settings may have changed it, or the sync may have landed.
   */
  const recheck = async () => {
    const current = await getCopyTargetNode(worker.nodeId);
    if (
      !current?.portableWorker ||
      current.nodeId !== worker.nodeId ||
      !samePolicy(current, saved?.workerGitHub)
    ) {
      setChanged(true);
      return false;
    }
    if (current.workerGitHubSync === "synced") {
      onCopy(true);
      return false;
    }
    if (current.workerGitHubSync === "pending") {
      setSaved(current);
      return false;
    }
    return true;
  };

  const onRefresh = useEffectEvent(accept);
  useEffect(() => {
    if (changed || saved?.workerGitHubSync !== "pending") return;
    let active = true;
    const stop = startCoordinatedPoll({
      resource: "project-copy-github",
      target: worker.nodeId,
      intervalMs: 1500,
      read: async () => {
        try {
          const node = await getCopyTargetNode(worker.nodeId);
          if (!active) return;
          setReadFailed(false);
          onRefresh(node);
        } catch {
          // A failed read says nothing about the sync: keep the last confirmed
          // state and keep polling.
          if (active) setReadFailed(true);
        }
      },
    });
    return () => {
      active = false;
      stop();
    };
  }, [changed, saved, worker.nodeId]);

  const waiting = !changed && saved?.workerGitHubSync === "pending";
  return (
    <section className="space-y-3">
      <h3 className="font-medium">GitHub access for {worker.displayName}</h3>
      {!saved && !changed ? (
        <>
          <p className="text-sm text-muted-foreground">
            Private repositories need GitHub access. Trust stays on for this worker until you remove
            it in Settings → Machines.
          </p>
          <WorkerGitHubForm copying node={worker} onSaved={accept} onSkip={() => onCopy(false)} />
        </>
      ) : (
        <>
          <p role="status" className="text-sm">
            {changed
              ? "GitHub access changed. Check this worker’s settings before copying."
              : ((saved && syncMessage(saved)) ?? "Could not confirm GitHub access.")}
          </p>
          {waiting && readFailed && (
            <p className="text-xs text-muted-foreground">
              Could not check this worker’s sync. Still trying.
            </p>
          )}
          {saved && !changed && !waiting && saved.workerGitHubSync !== "synced" && (
            <WorkerGitHubForm
              copying
              node={saved}
              onSaved={accept}
              beforeSave={recheck}
              onSkip={() => onCopy(true)}
              skipLabel="Copy without waiting"
            />
          )}
          <Button variant="link" onClick={onSettings}>
            Settings → Machines → GitHub access
          </Button>
        </>
      )}
    </section>
  );
}

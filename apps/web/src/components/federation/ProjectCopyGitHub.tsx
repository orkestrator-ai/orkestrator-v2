import { startCoordinatedPoll } from "@/lib/coordinated-poll";
import { useEffect, useState, useEffectEvent } from "react";
import type { NodeView } from "@orkestrator/protocol/command-nodes";
import { WorkerGitHubForm, syncMessage } from "@/components/settings/machines/WorkerGitHubSection";
import { getCopyTargetNode } from "@/lib/portal/project-copy";
import { Button } from "@/components/ui/button";

export function ProjectCopyGitHub({
  worker,
  onCopy,
  onSettings,
}: {
  worker: NodeView;
  onCopy: (trusted: boolean) => void;
  onSettings: () => void;
}) {
  const [saved, setSaved] = useState<NodeView | null>(null);
  const [changed, setChanged] = useState(false);
  const accept = (view: NodeView | undefined, expected = saved?.workerGitHub) => {
    // A synced removal is not a grant. A concurrent edit must not resume this copy.
    if (
      !view?.portableWorker ||
      view.nodeId !== worker.nodeId ||
      !view.workerGitHub ||
      (expected &&
        (view.workerGitHub.source !== expected.source ||
          view.workerGitHub.containers !== expected.containers))
    ) {
      setChanged(true);
      return;
    }
    if (view.workerGitHubSync === "synced") onCopy(true);
    else setSaved(view);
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
          if (active) onRefresh(node);
        } catch {
          if (active) setSaved({ ...saved, workerGitHubSync: "failed" });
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
          {saved && !changed && !waiting && saved.workerGitHubSync !== "synced" && (
            <WorkerGitHubForm copying node={saved} onSaved={accept} />
          )}
          <Button variant="link" onClick={onSettings}>
            Settings → Machines → GitHub access
          </Button>
        </>
      )}
    </section>
  );
}

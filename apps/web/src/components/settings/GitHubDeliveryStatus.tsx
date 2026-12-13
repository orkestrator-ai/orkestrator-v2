import { useEffect, useState } from "react";
import type { GitHubDeliverySnapshot } from "@orkestrator/protocol/contract/domains/docker";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import * as backend from "@/lib/backend";
import { useAccountMachine } from "./account-machine";

const labels = {
  pending: "Pending",
  applying: "Updating…",
  stopped: "Waiting for start",
  failed: "Update failed",
  updated: "Updated",
};

export function GitHubDeliveryStatus({ saving }: { saving: boolean }) {
  const { machine } = useAccountMachine();
  const [snapshot, setSnapshot] = useState<GitHubDeliverySnapshot>();
  const [offset, setOffset] = useState(0);
  const [stale, setStale] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [unconfirmed, setUnconfirmed] = useState(false);

  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      let delay = 5000;
      try {
        const next = await backend.getGithubDelivery(offset, machine);
        if (closed) return;
        if (offset && offset >= (next.operation?.total ?? 0)) setOffset(0);
        setSnapshot(next);
        setStale(false);
        if (next.operation?.actions.includes("refresh")) delay = 1000;
      } catch {
        if (!closed) setStale(true);
      }
      if (!closed) timer = setTimeout(read, delay);
    }
    void read();
    return () => {
      closed = true;
      clearTimeout(timer);
    };
  }, [machine, offset, saving, retrying]);

  const operation = snapshot?.operation;
  if (!snapshot && !stale)
    return (
      <div role="status" aria-label="Loading container updates" className="px-4 pb-3">
        <Skeleton className="h-4 w-48" />
      </div>
    );
  if (!operation && !stale) return null;
  async function retry() {
    if (!snapshot || !operation) return;
    setRetrying(true);
    setUnconfirmed(false);
    try {
      const accepted = await backend.retryGithubDelivery(
        {
          installationId: snapshot.installationId,
          operationId: operation.operationId,
          revision: operation.revision,
        },
        machine,
      );
      setUnconfirmed(!accepted);
    } catch {
      setUnconfirmed(true);
    } finally {
      setRetrying(false);
    }
  }
  return (
    <div className="space-y-2 border-t border-zinc-800 px-4 py-3 text-xs text-muted-foreground">
      {stale && (
        <p role="status">
          Container update status unavailable. Check the connection and backend version.
        </p>
      )}
      {operation && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="font-medium text-foreground">
              {operation.state === "admitted"
                ? "Settings saved. Container updates scheduled."
                : operation.state === "succeeded" && !operation.total
                  ? "Settings saved. No containers to update."
                  : `Settings saved. ${operation.updated} of ${operation.total} containers updated.`}
            </p>
            {operation.state === "running" && <span>Updates in progress</span>}
            {operation.actions.includes("retry") && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving || stale || retrying}
                onClick={retry}
              >
                Retry outstanding updates
              </Button>
            )}
          </div>
          {unconfirmed && operation.actions.includes("retry") && (
            <p role="status">Retry unconfirmed. Check the latest status before retrying.</p>
          )}
          {operation.results.length > 0 && (
            <details>
              <summary className="cursor-pointer">Container details</summary>
              <ul className="mt-2 space-y-1">
                {operation.results.map((item) => (
                  <li
                    key={item.environmentId}
                    className="flex flex-col gap-0.5 border-t border-zinc-800 py-1.5 sm:flex-row sm:justify-between sm:gap-2"
                  >
                    <span className="break-all font-mono">{item.environmentId}</span>
                    <span className={item.state === "failed" ? "text-destructive" : undefined}>
                      {labels[item.state]}
                    </span>
                  </li>
                ))}
              </ul>
              {offset > 0 && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setOffset(Math.max(0, offset - 25))}
                >
                  Previous containers
                </Button>
              )}
              {offset + operation.results.length < operation.total && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setOffset(offset + operation.results.length)}
                >
                  Next containers
                </Button>
              )}
            </details>
          )}
        </>
      )}
    </div>
  );
}

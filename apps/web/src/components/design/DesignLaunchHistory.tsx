import { useEffect, useState } from "react";
import {
  designGetLaunchCommand,
  designRetryLinkCommand,
  type DesignLaunchProgress,
} from "@orkestrator/protocol/contract/domains/design";
import { Button } from "@/components/ui/button";
import { design } from "@/lib/design-client";
import { useNodeScope } from "@/lib/node-scope/providers";
import type { DesignPlacement } from "./design-open";

export function DesignLaunchHistory({
  environmentId,
  onOpen,
}: {
  environmentId: string;
  onOpen: (id: string, placement: DesignPlacement) => string | null;
}) {
  const scope = useNodeScope();
  const [page, setPage] = useState<{
    installationId: string;
    operations: readonly DesignLaunchProgress[];
    more: boolean;
  } | null>(null);
  const [before, setBefore] = useState<string>();
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  // Launches seen in progress here stay listed once they succeed: the library beside this
  // list loaded before their canvas existed and would not offer it.
  const [watched, setWatched] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function read() {
      try {
        const next = await design(scope).command(designGetLaunchCommand, {
          environmentId,
          ...(before ? { before } : {}),
        });
        if (closed) return;
        setError(null);
        setPage(next);
        const active = next.operations.filter((op) => op.actions.includes("refresh"));
        if (active.length)
          setWatched((seen) =>
            active.every((op) => seen.has(op.operationId))
              ? seen
              : new Set([...seen, ...active.map((op) => op.operationId)]),
          );
        if (next.operations.some((op) => op.actions.includes("refresh")))
          timer = setTimeout(read, 1000);
      } catch {
        if (!closed) setError("Launch history unavailable.");
      }
    }
    const reconnect = () => setReload((n) => n + 1);
    window.addEventListener("online", reconnect);
    window.addEventListener("focus", reconnect);
    void read();
    return () => {
      window.removeEventListener("online", reconnect);
      window.removeEventListener("focus", reconnect);
      closed = true;
      clearTimeout(timer);
    };
  }, [scope, environmentId, before, reload]);
  const refresh = () => {
    setError(null);
    setReload((n) => n + 1);
  };
  async function retry(op: DesignLaunchProgress) {
    if (!page) return;
    try {
      await design(scope).command(designRetryLinkCommand, {
        environmentId,
        installationId: page.installationId,
        requestId: op.requestId,
        operationId: op.operationId,
      });
      refresh();
    } catch {
      setError("Could not link the conversation. Try again.");
    }
  }
  return (
    <div className="grid max-h-64 gap-1 mb-2 empty:mb-0 overflow-auto text-sm">
      {page?.operations
        .filter((op) => op.state !== "succeeded" || watched.has(op.operationId))
        .map((op) => (
          <div key={op.operationId} role="status" className="flex flex-wrap items-center gap-2">
            <span>
              Design {op.canvasId?.slice(0, 8) ?? op.requestId.slice(0, 8)} ·{" "}
              {op.actions.includes("refresh")
                ? "Creating workspace…"
                : op.state === "succeeded"
                  ? "Workspace ready"
                  : op.stage === "queue-uncertain"
                    ? "Brief delivery uncertain"
                    : op.stage === "link-session"
                      ? "Conversation link failed"
                      : op.state === "interrupted"
                        ? "Launch interrupted"
                        : "Launch failed"}
            </span>
            {op.actions.includes("open") && op.canvasId && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setError(onOpen(op.canvasId!, "current"))}
              >
                Open design
              </Button>
            )}
            {op.actions.includes("retry-link") && (
              <Button size="sm" onClick={() => void retry(op)}>
                Retry link
              </Button>
            )}
          </div>
        ))}
      {error && (
        <div role="status">
          {error}{" "}
          <Button size="sm" variant="ghost" onClick={refresh}>
            Refresh
          </Button>
        </div>
      )}
      {page?.more && (
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setBefore(page.operations.at(-1)?.operationId)}
        >
          Older launches
        </Button>
      )}
      {before && (
        <Button variant="ghost" size="sm" onClick={() => setBefore(undefined)}>
          Latest launches
        </Button>
      )}
    </div>
  );
}

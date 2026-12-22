import { Copy } from "lucide-react";
import { toast } from "sonner";
import type { HostWorkerStatus } from "@orkestrator/protocol/host-maintenance";
import { Button } from "@/components/ui/button";

function HostCommand({ command }: { command: string }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast.success("Command copied to clipboard");
    } catch {
      toast.error("Failed to copy to clipboard");
    }
  };
  return (
    <span className="flex items-center justify-between gap-2 rounded-md bg-muted py-1 pl-3 pr-1">
      <code className="min-w-0 text-xs text-foreground [overflow-wrap:anywhere]">{command}</code>
      <Button
        variant="ghost"
        size="icon"
        className="h-7 w-7 shrink-0"
        aria-label={`Copy ${command}`}
        onClick={() => void copy()}
      >
        <Copy className="h-3.5 w-3.5" aria-hidden="true" />
      </Button>
    </span>
  );
}

/**
 * What an update from here leaves out on a portable worker whose update
 * helper is off, and the commands for its Docker host.
 */
export function WorkerContainerNotice({ worker }: { worker: HostWorkerStatus }) {
  if (worker.helper) return null;
  return (
    <div
      className="space-y-3 rounded-md border border-border/60 p-3 text-sm text-muted-foreground"
      data-testid="worker-container-notice"
    >
      {worker.containerOutdated && (
        <div className="space-y-2">
          <p>
            <span className="font-medium text-foreground">
              The worker container is out of date.
            </span>{" "}
            Updates from here change only the backend. To update the container, the backend and the{" "}
            <code className="text-xs">ork-worker</code> command together, run this on the Docker
            host:
          </p>
          <HostCommand command="ork-worker update" />
        </div>
      )}
      <div className="space-y-2">
        <p>
          {worker.containerOutdated ? "To" : "Updates from here change only the backend. To"} update
          the container from here too, turn on the update helper on the Docker host. It holds the
          Docker socket, which is effectively administrator access to that host.
        </p>
        <HostCommand command="ork-worker helper on" />
      </div>
    </div>
  );
}

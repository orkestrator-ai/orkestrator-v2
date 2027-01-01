import { useState } from "react";
import { Copy, FileText, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Schema } from "effect";
import {
  nodeDiagnosticsSchema,
  type NodeDiagnostics,
} from "@orkestrator/protocol/contract/domains/nodes";
import { assertNodeDiagnosticsBounds } from "@orkestrator/protocol/contract/domains/nodes/diagnostics-bounds";
import type { NodeView } from "@orkestrator/protocol/command-nodes";
import { hasErrorCode } from "@orkestrator/protocol/contract/ipc-error";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { writeText } from "@/lib/native/clipboard";
import { nodesApiOver } from "@/lib/node-scope/domains/nodes";
import { formatDiagnosticsBytes } from "../DatabaseStorageCard";
import { machineInvoke } from "./machine-access";
import { LinkRefusedNotice, type LinkRepair } from "./MachineLinkRepair";
import { FormError, MachineSection, formatMachineTime } from "./machine-ui";

function uptime(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  if (!minutes) return `${seconds}s`;
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function Snapshot({ data }: { data: NodeDiagnostics }) {
  const { portable, failures } = data;
  const stats = [
    ["Version", data.version],
    ["Uptime", uptime(data.uptimeSeconds)],
    [
      "Free disk",
      data.freeDiskBytes === null ? "Unknown" : formatDiagnosticsBytes(data.freeDiskBytes),
    ],
    ["Free memory", formatDiagnosticsBytes(data.freeMemoryBytes)],
  ];
  return (
    <>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        {stats.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-zinc-400">{label}</dt>
            <dd className="mt-0.5 break-all text-sm font-medium tabular-nums text-zinc-100">
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <p className="text-xs text-zinc-400">
        Build {data.buildCommit?.slice(0, 12) ?? "unknown"} · {formatMachineTime(data.capturedAt)}
      </p>
      {portable && (
        <div className="space-y-1 [overflow-wrap:anywhere] border-t border-zinc-800 pt-3 text-xs text-zinc-300">
          <p>
            Docker{" "}
            {portable.docker
              ? `${portable.docker.version} · ${portable.docker.driver} · ${portable.docker.running} of ${portable.docker.total} running · ${portable.docker.images} images`
              : "unavailable"}
          </p>
          <p>
            Tailscale · {portable.tailscale.name ?? "Unknown machine"} ·{" "}
            {portable.tailscale.state ?? "Unavailable"} · Serve {portable.tailscale.serve}
          </p>
          {portable.containers?.length ? (
            <details>
              <summary className="cursor-pointer py-1">
                Recent containers ({portable.containers.length})
              </summary>
              {portable.containers.map((c) => (
                <p className="break-all font-mono" key={c.id}>
                  {c.id} {c.name} · {c.state}
                </p>
              ))}
            </details>
          ) : (
            <p>{portable.containers ? "No containers" : "Container list unavailable"}</p>
          )}
        </div>
      )}
      {failures.length ? (
        <details className="text-xs">
          <summary className="cursor-pointer font-medium text-amber-400">
            Recent failures ({failures.length})
          </summary>
          {failures.map((f, i) => (
            <div
              key={i}
              className="mt-2 space-y-1 [overflow-wrap:anywhere] border-l-2 border-amber-500/40 pl-3 text-zinc-300"
            >
              <p>
                {f.name} · {f.step}
                {f.exitCode !== null && ` · exit ${f.exitCode}`}
              </p>
              <p className="break-all text-zinc-400">
                {f.environmentId} · {formatMachineTime(f.at)}
              </p>
              <p>{f.message}</p>
              {f.output.length > 0 && (
                <pre className="max-h-32 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {f.output.join("\n")}
                </pre>
              )}
            </div>
          ))}
        </details>
      ) : (
        <p className="text-xs text-zinc-400">No recent failures</p>
      )}
      <div>
        <h5 className="mb-1.5 text-xs font-medium text-zinc-300">
          Backend log{data.truncated && " · showing recent matches only"}
        </h5>
        {data.logs.length ? (
          <pre
            tabIndex={0}
            aria-label="Backend log"
            className="max-h-60 select-text overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] rounded-md border border-zinc-800 bg-black/40 p-3 font-mono text-xs leading-5 text-zinc-300"
          >
            {data.logs.join("\n")}
          </pre>
        ) : (
          <p className="text-xs text-zinc-400">No matching log lines</p>
        )}
      </div>
    </>
  );
}

export function MachineDiagnostics({ node, repair }: { node: NodeView; repair: LinkRepair }) {
  const { nodeId } = node;
  const [data, setData] = useState<NodeDiagnostics | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<"link" | "other" | null>(null);
  const [filter, setFilter] = useState("");
  const [applied, setApplied] = useState("");
  async function read() {
    setLoading(true);
    setFailed(null);
    try {
      const invoke = machineInvoke({ role: "node", nodeId });
      if (!invoke) throw new Error();
      const snapshot = await nodesApiOver(invoke).get_node_diagnostics(filter ? { filter } : {});
      setData(
        assertNodeDiagnosticsBounds(Schema.decodeUnknownSync(nodeDiagnosticsSchema)(snapshot)),
      );
      setApplied(filter);
    } catch (error) {
      // A machine from before the code says it only in these words.
      const link = hasErrorCode(
        error,
        "node-diagnostics-link",
        "Diagnostics require an attached command node.",
      );
      setFailed(link ? "link" : "other");
    } finally {
      setLoading(false);
    }
  }
  // The machine is known to refuse before anyone asks for its logs.
  const refused = !loading && (failed === "link" || (!failed && node.connection.linkRefused));
  return (
    <MachineSection
      title="Logs and diagnostics"
      description="Read a redacted snapshot from this machine."
      action={
        !data && !loading && !refused ? (
          <Button
            size="sm"
            variant="outline"
            className="shrink-0 gap-1.5"
            onClick={() => void read()}
          >
            <FileText className="size-3.5" />
            {failed ? "Try again" : "View logs"}
          </Button>
        ) : null
      }
    >
      {loading && !data && (
        <div role="status" aria-label="Loading diagnostics" className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-32 w-full" />
        </div>
      )}
      {refused && (
        <LinkRefusedNotice
          node={node}
          repair={repair}
          onRepaired={() => void read()}
          className="rounded-md border border-amber-500/30 bg-amber-500/[0.07] px-3 py-2 text-sm"
        />
      )}
      {failed === "other" && (
        <FormError
          message={`Could not read diagnostics. Check the connection and machine version.${data ? " The previous snapshot may be out of date." : ""}`}
        />
      )}
      {data && (
        <div
          className="min-w-0 space-y-3 rounded-lg border border-zinc-800 bg-zinc-900/40 p-3"
          aria-busy={loading}
        >
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault();
              if (!loading) void read();
            }}
          >
            <Input
              aria-label="Filter backend log"
              placeholder="Filter backend log"
              className="h-8 min-w-32 flex-1 text-xs"
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              maxLength={128}
            />
            <Button type="submit" variant="outline" size="sm" disabled={loading}>
              <RefreshCw className="size-3.5" />
              {filter !== applied ? "Apply" : "Refresh"}
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                void writeText(JSON.stringify(data, null, 2)).then(
                  () => toast.success("Diagnostics copied"),
                  () => toast.error("Could not copy diagnostics"),
                );
              }}
            >
              <Copy className="size-3.5" />
              Copy snapshot
            </Button>
          </form>
          <Snapshot data={data} />
        </div>
      )}
    </MachineSection>
  );
}

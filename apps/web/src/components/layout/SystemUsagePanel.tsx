import { useId, useState, type ComponentType, type SVGProps } from "react";
import { CircuitBoard, Cpu, HardDrive, MemoryStick } from "lucide-react";
import type { SystemUsageSnapshot } from "@/lib/backend";
import { formatSampleTime } from "@/hooks/useSystemUsage";

// The host meters, apart from the agent-information panels: the title bar
// shows them at first paint, while the panels load when the popover first
// opens (efficiency item 2011).

function SystemMetric({
  icon: Icon,
  label,
  value,
  align = "center",
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  label: string;
  value: number | null | undefined;
  align?: "start" | "center" | "end";
}) {
  const [labelOpen, setLabelOpen] = useState(false);
  const formatted = typeof value === "number" ? `${Math.round(value)}%` : "—";
  const labelId = useId();
  return (
    <div
      className="relative min-w-0"
      onMouseEnter={() => setLabelOpen(true)}
      onMouseLeave={() => setLabelOpen(false)}
    >
      <button
        type="button"
        className="flex w-full min-w-0 items-center justify-center gap-1.5 rounded-md border border-border/60 bg-muted/20 px-1.5 py-2 text-muted-foreground transition-colors hover:border-border hover:bg-muted/40 hover:text-foreground focus-hairline"
        aria-label={`${label}: ${formatted}`}
        aria-describedby={labelOpen ? labelId : undefined}
        onClick={() => setLabelOpen(true)}
        onFocus={() => setLabelOpen(true)}
        onBlur={() => setLabelOpen(false)}
      >
        <Icon className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span className="truncate font-mono text-xs tabular-nums text-foreground">{formatted}</span>
      </button>
      {labelOpen ? (
        <div
          id={labelId}
          role="tooltip"
          className={`pointer-events-none absolute top-[calc(100%+0.375rem)] z-50 w-max rounded-md border border-zinc-700/70 bg-zinc-900/95 px-2.5 py-1.5 text-xs text-popover-foreground shadow-lg ${
            align === "start" ? "left-0" : align === "end" ? "right-0" : "left-1/2 -translate-x-1/2"
          }`}
        >
          {label}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Host meters shared by the title bar and the agent-information popover.
 *
 * `stale` comes from the shared usage read (`useSystemUsage`): it is judged on
 * this client's clock from when the retained sample was requested, so a remote
 * backend's clock skew cannot make an old sample look current, and a failed
 * refresh never makes it look newer. `sampledAt` is the backend's own
 * measurement time, surfaced so the user can tell which sample is shown.
 */
export function SystemUsagePanel({
  usage,
  stale: staleSample,
  failed = false,
  sampledAt = null,
  heading = true,
}: {
  usage: SystemUsageSnapshot | null;
  stale: boolean;
  /** The read failed: with no sample to show, say so rather than look like it is loading. */
  failed?: boolean;
  sampledAt?: string | null;
  heading?: boolean;
}) {
  const freshUsage = usage && !staleSample ? usage : null;
  const stale = usage !== null && freshUsage === null;
  const unavailable = stale || (usage === null && failed);
  const sampleTime = formatSampleTime(sampledAt);
  return (
    <section
      className={heading ? "mb-4 border-b border-border/60 pb-4" : undefined}
      aria-label="System usage"
      title={sampleTime ? `${stale ? "Last sampled" : "Sampled"} at ${sampleTime}` : undefined}
      data-sampled-at={sampledAt ?? undefined}
    >
      {heading || unavailable ? (
        <div className="flex items-center justify-between gap-2 text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
          {heading ? <span>System</span> : null}
          {unavailable ? <span role="status">Data unavailable</span> : null}
        </div>
      ) : null}
      <div
        className={
          heading || unavailable ? "mt-2 grid grid-cols-4 gap-1.5" : "grid grid-cols-4 gap-1.5"
        }
      >
        <SystemMetric
          icon={Cpu}
          label="Central processing unit (CPU) usage"
          value={freshUsage?.cpuPercent}
          align="start"
        />
        <SystemMetric
          icon={MemoryStick}
          label="Random-access memory (RAM) usage"
          value={freshUsage?.ramPercent}
        />
        <SystemMetric
          icon={CircuitBoard}
          label="Graphics processing unit (GPU) usage"
          value={freshUsage?.gpuPercent}
        />
        <SystemMetric
          icon={HardDrive}
          label="Disk storage usage"
          value={freshUsage?.diskPercent}
          align="end"
        />
      </div>
    </section>
  );
}

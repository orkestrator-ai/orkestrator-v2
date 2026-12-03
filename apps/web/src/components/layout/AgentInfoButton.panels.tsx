import type { WorkspaceConnectionPath } from "@/lib/portal/workspaces";
import {
  useEffect,
  useId,
  useState,
  type ComponentType,
  type ReactNode,
  type SVGProps,
} from "react";
import { ChevronRight, CircuitBoard, Cpu, HardDrive, MemoryStick } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { CostAmount } from "@/components/usage/CostAmount";
import type { SystemUsageSnapshot } from "@/lib/backend";
import { formatSampleTime, SYSTEM_USAGE_STALE_AFTER_MS } from "@/hooks/useSystemUsage";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import type { AgentRateLimitWindow, ContextUsageSnapshot } from "@/lib/context-usage";
import { formatTokenCount } from "@/lib/context-usage";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import { ContinuationExplanation } from "./AgentInfoContinuation";
import type {
  NativeAgentAccountUsageWindow,
  NativeAgentMcpServer,
  NativeAgentMcpServerAction,
  NativeAgentRuntimeNotice,
  NativeAgentRuntimeSummary,
} from "@orkestrator/protocol/native-agent";
import { noticeCodeTitle } from "@orkestrator/protocol/native-agent";
import { formatRetryAfter } from "@orkestrator/protocol/provider-failures";

function formatUsd(value: number): string {
  if (value === 0) return "$0.00";
  if (value < 0.01) return `$${value.toFixed(4)}`;
  return `$${value.toFixed(2)}`;
}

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

export { SYSTEM_USAGE_STALE_AFTER_MS };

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

function formatDuration(value: number): string {
  if (value < 1_000) return `${Math.round(value)}ms`;
  const seconds = value / 1_000;
  if (seconds < 60) return `${seconds.toFixed(seconds < 10 ? 1 : 0)}s`;
  return `${Math.floor(seconds / 60)}m ${Math.round(seconds % 60)}s`;
}

export function formatCount(value: number, singular: string): string {
  return `${value} ${singular}${value === 1 ? "" : "s"}`;
}

const RESET_DATE_TIME_FORMAT_OPTIONS = {
  weekday: "short",
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
} satisfies Intl.DateTimeFormatOptions;

const WEEK_MINUTES = 7 * 24 * 60;
const DAY_MINUTES = 24 * 60;
// Approximate span for a month named without a reset instant to measure from.
const MONTH_MINUTES = 30 * DAY_MINUTES;
const MINUTE_MS = 60_000;

const SPELLED_HOURS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
};

/**
 * The period a limit covers, read from its name.
 *
 * A compatibility fallback only. Providers that report a duration are believed;
 * this exists because several name the period without measuring it —
 * older Claude bridges called its windows "Weekly" and "Five Hour", Codex's
 * retained account rows arrive as "Weekly limit" and "5-hour limit" — and a
 * window whose length is known by name can still be placed in time.
 */
export function labelWindowMinutes(label: string): number | null {
  if (/\bmonth(ly)?\b/i.test(label)) return MONTH_MINUTES;
  if (/\bweek(ly)?\b/i.test(label)) return WEEK_MINUTES;
  if (/\bdaily\b/i.test(label)) return DAY_MINUTES;
  const numericHours = label.match(/\b(\d+)\s*(?:-\s*)?h(?:ours?|r)?\b/i);
  if (numericHours) {
    const hours = Number(numericHours[1]);
    if (Number.isFinite(hours) && hours > 0) return hours * 60;
  }
  const spelledHours = label.match(/\b([a-z]+)[\s-]+hours?\b/i);
  const spelled = spelledHours ? SPELLED_HOURS[spelledHours[1]!.toLowerCase()] : undefined;
  return spelled === undefined ? null : spelled * 60;
}

/**
 * True when a label names a calendar month rather than a fixed span.
 *
 * A month is not a fixed number of minutes, so a reported or name-derived
 * duration is a fallback only; `windowDurationMinutes` prefers the real
 * calendar boundary whenever a reset instant is available.
 */
export function labelWindowIsMonth(label: string): boolean {
  return /\bmonth(ly)?\b/i.test(label);
}

/**
 * Length, in minutes, of the calendar month that ends at `resetMs`.
 *
 * OpenCode Zen names its windows without reporting a duration, so a monthly
 * limit has no fixed span to measure back from. The period is the calendar
 * month before the reset instant, which makes the marker correct across
 * 28-, 29-, 30- and 31-day months instead of drifting by up to a day.
 */
function calendarMonthMinutes(resetMs: number): number | null {
  const reset = new Date(resetMs);
  if (!Number.isFinite(reset.getTime())) return null;
  // UTC arithmetic on purpose: a reset instant is absolute, so the calendar
  // boundary is the same month regardless of the host's timezone.
  const start = new Date(resetMs);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - 1);
  const daysInPriorMonth = new Date(
    Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0),
  ).getUTCDate();
  start.setUTCDate(Math.min(day, daysInPriorMonth));
  const durationMs = reset.getTime() - start.getTime();
  return durationMs > 0 ? durationMs / MINUTE_MS : null;
}

/** Anything that occupies a bounded quota period, however the provider named it. */
export interface TimedWindow {
  label: string;
  resetsAt?: string;
  windowMinutes?: number;
}

export function windowDurationMinutes(window: TimedWindow): number | null {
  const reported = window.windowMinutes;
  if (reported !== undefined) {
    return Number.isFinite(reported) && reported > 0 ? reported : null;
  }
  // A calendar month has no fixed span; measure the real one when the reset
  // instant is known, so a 31-day month is not drawn as 30 days.
  if (window.resetsAt && labelWindowIsMonth(window.label)) {
    const resetMs = new Date(window.resetsAt).getTime();
    const calendar = calendarMonthMinutes(resetMs);
    if (calendar !== null) return calendar;
  }
  return labelWindowMinutes(window.label);
}

export function formatResetDateTime(value: string, locales?: Intl.LocalesArgument): string | null {
  const resetDate = new Date(value);
  if (!Number.isFinite(resetDate.getTime())) return null;
  return resetDate.toLocaleString(locales, RESET_DATE_TIME_FORMAT_OPTIONS);
}

/**
 * Locate the current time within a limit period.
 *
 * Every provider's windows are placed on the same terms: the reset instant is
 * the end of the period and the duration measures back from it, so a bar's
 * fill can be read against how much of the period has actually elapsed. A
 * window whose length neither the provider nor its name gives up is left
 * unmarked rather than guessed at.
 */
export function limitWindowPosition(limit: TimedWindow, nowMs: number): number | null {
  const durationMinutes = windowDurationMinutes(limit);
  if (durationMinutes === null || !limit.resetsAt) return null;

  const resetMs = new Date(limit.resetsAt).getTime();
  if (!Number.isFinite(resetMs) || !Number.isFinite(nowMs)) return null;
  const durationMs = durationMinutes * MINUTE_MS;
  const periodStartMs = resetMs - durationMs;
  if (nowMs < periodStartMs || nowMs > resetMs) return null;
  return ((nowMs - periodStartMs) / durationMs) * 100;
}

export function Metric({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail?: string;
}) {
  return (
    <div className="min-w-0 border-l border-border/70 pl-3">
      <div className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
        {label}
      </div>
      <div className="mt-1 truncate font-mono text-sm tabular-nums text-foreground">{value}</div>
      {detail ? (
        <div className="mt-0.5 truncate text-[10px] text-muted-foreground">{detail}</div>
      ) : null}
    </div>
  );
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function formatNoticeTime(value: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date.toLocaleString() : null;
}

function RuntimeNoticeCard({
  notice,
  noticeId,
  providerLabel,
  openNoticeId,
  onOpenNoticeChange,
}: {
  notice: NativeAgentRuntimeNotice;
  noticeId: string;
  providerLabel: string;
  openNoticeId: string | null;
  onOpenNoticeChange: (noticeId: string | null) => void;
}) {
  const count = notice.count ?? 1;
  const occurrences = notice.occurrences ?? [];
  const severity = notice.severity ?? "warning";
  const appearance =
    severity === "error"
      ? {
          button:
            "border-destructive/35 bg-destructive/10 text-failure hover:border-destructive/55 hover:bg-destructive/15",
          dialog: "border-destructive/30",
          summary: "border-destructive/30 bg-destructive/10",
          title: "text-failure",
          method: "text-failure/65",
        }
      : severity === "info"
        ? {
            button:
              "border-border/70 bg-muted/20 text-foreground/80 hover:border-border hover:bg-muted/35",
            dialog: "border-border",
            summary: "border-border/70 bg-muted/20",
            title: "text-foreground",
            method: "text-muted-foreground",
          }
        : {
            button:
              "border-amber-500/20 bg-amber-500/5 text-amber-100/80 hover:border-amber-400/35 hover:bg-amber-500/10",
            dialog: "border-amber-500/20",
            summary: "border-amber-500/20 bg-amber-500/5",
            title: "text-amber-100",
            method: "text-amber-100/55",
          };
  return (
    <Dialog
      open={openNoticeId === noticeId}
      onOpenChange={(open) => onOpenNoticeChange(open ? noticeId : null)}
    >
      <DialogTrigger asChild>
        <button
          type="button"
          className={cn(
            "group flex w-full items-center gap-2 rounded-md border px-2.5 py-2 text-left text-xs transition-colors focus-hairline",
            appearance.button,
          )}
          aria-label={`Show details for ${notice.message}`}
          data-notice-code={notice.code}
        >
          <span className="min-w-0 flex-1">
            {/* A coded notice leads with the shared title, so the same
                condition reads the same whichever provider raised it. */}
            {notice.code ? (
              <span className="mb-0.5 block text-[10px] font-medium uppercase tracking-[0.12em] opacity-75">
                {noticeCodeTitle(notice.code)}
              </span>
            ) : null}
            {notice.message}
            {count > 1 ? ` (${count})` : ""}
          </span>
          <ChevronRight className="h-3.5 w-3.5 shrink-0 opacity-55 transition-transform group-hover:translate-x-0.5 group-hover:opacity-90" />
        </button>
      </DialogTrigger>
      <DialogContent size="xl" className={appearance.dialog}>
        <DialogHeader>
          <DialogTitle>
            {notice.code
              ? `${providerLabel}: ${noticeCodeTitle(notice.code)}`
              : `${providerLabel} runtime ${severity === "error" ? "error" : "notice"}`}
          </DialogTitle>
          <DialogDescription>
            {count === 1 ? "One occurrence" : `${count} occurrences`}. Sensitive values and local
            paths are redacted.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className={cn("rounded-lg border p-3", appearance.summary)}>
            <div className={cn("text-sm font-medium", appearance.title)}>{notice.message}</div>
            {notice.method ? (
              <div className={cn("mt-1 font-mono text-[11px]", appearance.method)}>
                {notice.method}
              </div>
            ) : null}
          </div>
          {occurrences.length > 0 ? (
            <div className="max-h-[min(55vh,28rem)] space-y-2 overflow-y-auto pr-1">
              {occurrences.map((occurrence, index) => {
                const time = formatNoticeTime(occurrence.receivedAt);
                return (
                  <div
                    key={`${occurrence.receivedAt ?? "unknown"}-${index}`}
                    className="rounded-lg border border-border/70 bg-muted/20 p-3"
                  >
                    {time ? (
                      <time
                        dateTime={occurrence.receivedAt}
                        className="mb-1.5 block text-[10px] uppercase tracking-[0.12em] text-muted-foreground"
                      >
                        {time}
                      </time>
                    ) : null}
                    <div className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/85">
                      {occurrence.detail ?? `${providerLabel} did not provide additional detail.`}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="rounded-lg border border-border/70 bg-muted/20 p-3 text-sm text-muted-foreground">
              {providerLabel} did not provide additional detail for this notice.
            </div>
          )}
          {count > occurrences.length && occurrences.length > 0 ? (
            <p className="text-[11px] text-muted-foreground">
              Showing the {occurrences.length} most recent occurrences.
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}

function rewindResultRecord(payload: unknown): Record<string, unknown> {
  const root = record(payload);
  // The bridge returns { status, result }. Flat payloads are also supported.
  const { result } = root;
  return result && typeof result === "object" && !Array.isArray(result) ? record(result) : root;
}

function summarizeRewindFiles(root: Record<string, unknown>): {
  files: string[];
  fileCount: number;
} {
  const candidates = [
    root.files,
    root.restoredFiles,
    root.changedFiles,
    root.filesRestored,
    root.filesChanged,
    record(root.preview).files,
  ];
  const list =
    candidates.find((value): value is unknown[] => Array.isArray(value) && value.length > 0) ??
    candidates.find((value): value is unknown[] => Array.isArray(value)) ??
    [];
  const files = list.flatMap((entry) => {
    if (typeof entry === "string") return [entry];
    const item = record(entry);
    for (const key of ["path", "file", "filePath", "name"]) {
      const value = item[key];
      if (typeof value === "string" && value.length > 0) return [value];
    }
    return [];
  });
  const reportedCount = [root.fileCount, root.count, root.totalFiles].find(
    (value): value is number =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
  );
  return {
    files,
    fileCount: files.length > 0 ? files.length : (reportedCount ?? 0),
  };
}

/** Read the dry-run file forecast for the confirmation dialog. */
export function summarizeRewindPreview(preview: unknown): { files: string[]; fileCount: number } {
  return summarizeRewindFiles(rewindResultRecord(preview));
}

/**
 * What the real (non-dry-run) rewind actually did, as one toast.
 *
 * The SDK reports `skippedLinks` as a count without a per-file cause. It also
 * does not say whether the file list includes skipped entries, so only an
 * applied result without reported skips can supply a restored count.
 */
export function summarizeRewindResult(result: unknown): {
  tone: "success" | "warning";
  message: string;
} {
  const payload = rewindResultRecord(result);
  const skipped = payload.skippedLinks;
  if (typeof skipped === "number" && Number.isSafeInteger(skipped) && skipped > 0) {
    const noun = skipped === 1 ? "file" : "files";
    return {
      tone: "warning",
      message: `Claude skipped ${skipped} ${noun} during the rewind. Check the working tree.`,
    };
  }
  // Read from the real result, never the dry run: an empty or unrecognised
  // answer claims no count at all.
  const { fileCount } = summarizeRewindFiles(payload);
  if (fileCount > 0) {
    return {
      tone: "success",
      message: `Claude restored ${fileCount} ${fileCount === 1 ? "file" : "files"}`,
    };
  }
  return { tone: "success", message: "Claude files rewound" };
}

/** One short line naming the message a destructive action is anchored to. */
export function describeRewindTarget(text: string | undefined): string {
  const normalized = (text ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) return "your most recent message";
  return normalized.length > 80 ? `“${normalized.slice(0, 80)}…”` : `“${normalized}”`;
}

/**
 * Runtime facts for any agent, from the neutral projection alone.
 *
 * There is deliberately no per-provider variant of this. Every count is
 * optional because the summary is assembled from whatever the provider
 * volunteered: Codex advertises MCP servers, skills and hooks, Grok its MCP
 * servers, commands and version, Cursor only its commands. Rendering a missing
 * count as "0" would report an absence of servers rather than an absence of an
 * answer, so unknown fields are omitted instead.
 *
 * Drift and notices are shown for every platform on the same terms: the count
 * of events the bridge did not recognise, the names of the most recent ones,
 * and each provider diagnostic as its own expandable card. This is
 * presentation only — the bounding, redaction and grouping all happened in the
 * bridge and the backend before it got here.
 */
export function AgentRuntimePanel({
  runtime,
  providerLabel,
  includeMetrics = true,
  openNoticeId,
  onOpenNoticeChange,
}: {
  runtime: NativeAgentRuntimeSummary | undefined;
  providerLabel: string;
  includeMetrics?: boolean;
  openNoticeId?: string | null;
  onOpenNoticeChange?: (noticeId: string | null) => void;
}) {
  const metrics = includeMetrics
    ? (
        [
          // The MCP section lists servers and tools when the session reports
          // them; the count is only for a session that does not.
          ["MCP", runtime?.mcp === undefined ? runtime?.mcpServers : undefined],
          ["Commands", runtime?.commands],
          ["Skills", runtime?.skills],
          ["Hooks", runtime?.hooks],
        ] as const
      ).flatMap(([label, value]) => (value === undefined ? [] : [{ label, value: String(value) }]))
    : [];

  const drift = runtime?.drift;
  const notices = (runtime?.notices ?? []).slice(-5);
  // Only a full history is worth the user's attention: it is why a new steer
  // is being refused. Counts and limits only; nothing here is actionable
  // beyond waiting, so no control is offered.
  const saturatedSteer = runtime?.steer?.saturated ? runtime.steer : undefined;

  if (
    metrics.length === 0 &&
    !runtime?.state &&
    !runtime?.version &&
    !drift &&
    !saturatedSteer &&
    notices.length === 0
  ) {
    return (
      <div className="text-xs text-muted-foreground">
        {providerLabel} does not report runtime details.
      </div>
    );
  }

  return (
    <div className="space-y-3">
      {metrics.length > 0 ? (
        <div className="grid grid-cols-3 gap-2">
          {metrics.map((metric) => (
            <Metric key={metric.label} label={metric.label} value={metric.value} />
          ))}
        </div>
      ) : null}
      {runtime?.state || runtime?.version ? (
        <div className="flex items-center justify-between gap-3 text-[10px] text-muted-foreground">
          <span>
            <span className="text-[11px] font-medium">{runtime.state ?? "state unavailable"}</span>
            {/* Which agent process the bridge runs: unchanged while one warm
                process takes every turn, higher once another starts. */}
            {runtime.runtimeGeneration !== undefined ? (
              <span
                data-testid="agent-runtime-generation"
                title={`The bridge has started ${providerLabel} process ${runtime.runtimeGeneration}; the number changes only when it starts another.`}
              >
                {` · process ${runtime.runtimeGeneration}`}
              </span>
            ) : null}
          </span>
          <span className={runtime.version ? undefined : "text-[11px] font-medium"}>
            {runtime.version ? `${providerLabel} ${runtime.version}` : "version unavailable"}
          </span>
        </div>
      ) : null}
      {drift ? (
        <div className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2">
          <div className="text-[11px] font-medium text-amber-100/90">
            {drift.unknownEvents === 1
              ? "1 event this bridge did not recognise"
              : `${drift.unknownEvents} events this bridge did not recognise`}
          </div>
          {drift.unknownKinds.length > 0 ? (
            <div className="mt-1 break-words font-mono text-[10px] leading-relaxed text-muted-foreground">
              {drift.unknownKinds.join(", ")}
            </div>
          ) : null}
        </div>
      ) : null}
      {saturatedSteer ? (
        <div
          className="rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2"
          data-testid="agent-runtime-steer-saturated"
        >
          <div className="text-[11px] font-medium text-amber-100/90">
            Steering is full for this turn
          </div>
          <div className="mt-1 text-[11px] leading-relaxed text-muted-foreground">
            New steering is refused until the turn finishes; the turn keeps running.{" "}
            <span className="font-medium">
              {`${saturatedSteer.entries} of ${saturatedSteer.limitEntries} records, ${formatSteerBytes(saturatedSteer.bytes)} of ${formatSteerBytes(saturatedSteer.limitBytes)}.`}
            </span>
          </div>
        </div>
      ) : null}
      {notices.length > 0 ? (
        <div className="space-y-1.5">
          {notices.map((notice) => {
            const noticeId =
              notice.id ??
              `${notice.source ?? "bridge"}\u0000${notice.severity ?? "warning"}\u0000${notice.method ?? "notice"}\u0000${notice.message}`;
            return (
              <RuntimeNoticeCard
                key={noticeId}
                notice={notice}
                noticeId={noticeId}
                providerLabel={providerLabel}
                openNoticeId={openNoticeId ?? null}
                onOpenNoticeChange={onOpenNoticeChange ?? (() => undefined)}
              />
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function formatSteerBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export type AgentInfoUsageSnapshot = Omit<ContextUsageSnapshot, "totalTokens" | "percentUsed"> & {
  totalTokens?: number;
  percentUsed?: number;
};

const DAILY_WINDOW_PREFIX = "daily:";
/** Trailing days the chart plots; providers report up to ninety buckets. */
const DAILY_CHART_DAYS = 30;

interface DailyTokenPoint {
  key: string;
  date: string;
  tokens: number;
}

/**
 * A day the chart can draw in full: a token count and nothing else.
 *
 * The chart plots one number per day, so any other populated field would be
 * dropped on the floor. Keep this in step with the payload fields of
 * `NativeAgentAccountUsageWindow`; a field missing here is a field the chart
 * would silently swallow.
 */
function isPlainTokenBucket(
  entry: NativeAgentAccountUsageWindow,
): entry is NativeAgentAccountUsageWindow & { tokens: number } {
  return (
    entry.tokens !== undefined &&
    entry.usedPercent === undefined &&
    entry.resetsAt === undefined &&
    entry.spendUsd === undefined &&
    entry.creditsRemaining === undefined &&
    entry.creditBalance === undefined &&
    entry.limitUsd === undefined
  );
}

/**
 * Separate the per-day token buckets from the account's quota windows.
 *
 * A provider can report months of daily buckets. Rendering one card per day
 * pushed the quota and credit windows the panel exists for far below the fold,
 * so the days become a single chart and only the remaining windows stay as
 * cards. A daily bucket the chart cannot represent in full — no token count to
 * plot, or a quota, reset or spend alongside it — falls back to a card where
 * every one of its fields can still be read.
 */
function splitAccountUsage(account: NativeAgentAccountUsageWindow[]): {
  windows: NativeAgentAccountUsageWindow[];
  daily: DailyTokenPoint[];
} {
  const windows: NativeAgentAccountUsageWindow[] = [];
  const daily: DailyTokenPoint[] = [];
  for (const entry of account) {
    const date = entry.window.startsWith(DAILY_WINDOW_PREFIX)
      ? entry.window.slice(DAILY_WINDOW_PREFIX.length)
      : null;
    if (date === null || !isPlainTokenBucket(entry)) {
      windows.push(entry);
      continue;
    }
    daily.push({ key: entry.window, date: entry.label ?? date, tokens: entry.tokens });
  }
  return { windows, daily };
}

/** Short day label, falling back to the provider's own string when unparseable. */
function formatDayLabel(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return date;
  return parsed.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Daily token consumption as a compact bar chart.
 *
 * Bars are scaled against the peak day rather than any quota, because the
 * provider reports consumption without a daily ceiling. Hovering a column
 * reads its day out above the plot; the newest day is the standing readout so
 * the chart says something before it is touched.
 */
function DailyTokenChart({ points }: { points: DailyTokenPoint[] }) {
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const plotted = points.slice(-DAILY_CHART_DAYS);
  const oldest = plotted[0];
  const latest = plotted[plotted.length - 1];
  if (!oldest || !latest) return null;

  const peak = plotted.reduce((highest, point) => Math.max(highest, point.tokens), 0);
  const readout = plotted.find((point) => point.key === hoveredKey) ?? latest;

  return (
    <section className="space-y-2" aria-label="Daily tokens">
      <div className="flex items-baseline justify-between gap-3">
        <div className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
          Daily tokens
        </div>
        <div className="shrink-0 font-mono text-[10px] tabular-nums text-muted-foreground">
          {formatDayLabel(readout.date)}{" "}
          <span className="text-[11px] font-medium text-foreground">
            {formatTokenCount(readout.tokens)}
          </span>
        </div>
      </div>
      <div className="flex h-14 items-stretch gap-[2px]" onMouseLeave={() => setHoveredKey(null)}>
        {plotted.map((point) => (
          <div
            key={point.key}
            role="img"
            aria-label={`${formatDayLabel(point.date)}: ${formatTokenCount(point.tokens)} tokens`}
            title={`${formatDayLabel(point.date)} · ${formatTokenCount(point.tokens)}`}
            className="flex min-w-[3px] flex-1 cursor-default items-end"
            onMouseEnter={() => setHoveredKey(point.key)}
          >
            <div
              className={`w-full rounded-t-[2px] ${
                point.key === readout.key ? "bg-primary" : "bg-primary/50"
              }`}
              style={{
                height: `${peak > 0 ? Math.max(2, (point.tokens / peak) * 100) : 2}%`,
              }}
            />
          </div>
        ))}
      </div>
      <div className="flex items-baseline justify-between gap-2 text-[10px] text-muted-foreground">
        <span className="truncate">{formatDayLabel(oldest.date)}</span>
        <span className="shrink-0 font-mono text-[11px] font-medium tabular-nums">
          Peak {plotted.length}d {formatTokenCount(peak)}
        </span>
        <span className="truncate">{formatDayLabel(latest.date)}</span>
      </div>
    </section>
  );
}

/**
 * One row of the account section, whatever the provider called it.
 *
 * Rate limits, quota windows and credit balances arrive on three different
 * payload shapes — Claude reports `rateLimits`, the provider-neutral
 * projection reports `account` windows, Codex reports both plus a separate
 * credit snapshot — and used to be drawn three different ways. They are all
 * the same thing to a reader: a named period, how much of it is spent, and
 * when it starts again. Normalising to one row type is what lets a single
 * component draw them identically for every provider.
 */
interface AccountRow {
  key: string;
  label: string;
  /**
   * A limit reported without a percentage is a window the provider says
   * exists but has not measured, which reads as "Available". A plain quota
   * window without one is just a set of counters and claims nothing.
   */
  kind: "limit" | "window" | "credits";
  usedPercent?: number;
  resetsAt?: string;
  windowMinutes?: number;
  tokens?: number;
  spendUsd?: number;
  limitUsd?: number;
  credit?: string;
  /** A rate limit's ceiling and what is left of it, in the provider's unit. */
  limit?: number;
  remaining?: number;
  /** How long the provider asked callers to wait, in milliseconds. */
  retryAfterMs?: number;
}

function creditSnapshotValue(credits: NonNullable<ContextUsageSnapshot["credits"]>): string {
  if (credits.unlimited) return "Unlimited";
  if (credits.balance !== undefined) return credits.balance;
  return credits.hasCredits ? "Available" : "Unavailable";
}

function accountWindowCredit(window: NativeAgentAccountUsageWindow): string | undefined {
  return (
    window.creditBalance ??
    (window.creditsRemaining !== undefined ? String(window.creditsRemaining) : undefined)
  );
}

function hasNonCreditWindowFacts(window: NativeAgentAccountUsageWindow): boolean {
  return (
    window.usedPercent !== undefined ||
    window.resetsAt !== undefined ||
    window.tokens !== undefined ||
    window.spendUsd !== undefined ||
    window.limitUsd !== undefined
  );
}

/**
 * Window ids a freshly read rate limit supersedes.
 *
 * A provider that reports the same quota twice — Codex retains `primary` and
 * `secondary` account rows while also answering a live rate-limit read — would
 * otherwise show it twice, at two different ages. The live read wins.
 */
const SUPERSEDED_WINDOW_IDS = new Set(["primary", "secondary"]);

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase();
}

/**
 * A rate limit reported as counts rather than a percentage still has a
 * spent fraction; without it a window with nothing left would read
 * "Available".
 */
function rateLimitUsedPercent(limit: AgentRateLimitWindow): number | undefined {
  if (limit.limit === undefined || limit.remaining === undefined || limit.limit <= 0) {
    return undefined;
  }
  return Math.min(100, Math.max(0, ((limit.limit - limit.remaining) / limit.limit) * 100));
}

/**
 * Everything account-scoped, from every provider, as one ordered list.
 *
 * Limits and quota windows are listed together in alphanumeric label order,
 * so the same limits read in the same order on every account and in every
 * view whatever order the provider reported them in; the credit balance
 * closes. A window that
 * names the same period as a limit is folded into that limit's row rather than
 * repeated beneath it, so a provider reporting spend alongside a percentage
 * reads as one window with two facts about it.
 */
function buildAccountRows({
  account,
  rateLimits,
  credits,
}: {
  account: NativeAgentAccountUsageWindow[] | undefined;
  rateLimits: AgentRateLimitWindow[] | undefined;
  credits: ContextUsageSnapshot["credits"];
}): { rows: AccountRow[]; daily: DailyTokenPoint[] } {
  const { windows, daily } = splitAccountUsage(account ?? []);
  const hasLimits = (rateLimits?.length ?? 0) > 0;

  const limitRows: AccountRow[] = (rateLimits ?? []).map((limit, index) => ({
    key: `limit:${index}:${limit.label}`,
    label: limit.label,
    kind: "limit" as const,
    ...(limit.usedPercent !== undefined
      ? { usedPercent: limit.usedPercent }
      : rateLimitUsedPercent(limit) !== undefined
        ? { usedPercent: rateLimitUsedPercent(limit) }
        : {}),
    ...(limit.resetsAt !== undefined ? { resetsAt: limit.resetsAt } : {}),
    ...(limit.windowMinutes !== undefined ? { windowMinutes: limit.windowMinutes } : {}),
    ...(limit.limit !== undefined ? { limit: limit.limit } : {}),
    ...(limit.remaining !== undefined ? { remaining: limit.remaining } : {}),
    ...(limit.retryAfterMs !== undefined ? { retryAfterMs: limit.retryAfterMs } : {}),
  }));
  const limitsByLabel = new Map(limitRows.map((row) => [normalizeLabel(row.label), row]));

  const windowRows: AccountRow[] = [];
  let creditWindow: NativeAgentAccountUsageWindow | undefined;
  let creditValueEmbedded = false;
  for (const window of windows) {
    if (window.window === "credits") {
      creditWindow ??= window;
      if (!hasNonCreditWindowFacts(window)) continue;
    }
    if (hasLimits && SUPERSEDED_WINDOW_IDS.has(window.window)) continue;
    const label = window.label ?? window.window;
    const merged = limitsByLabel.get(normalizeLabel(label));
    const windowCredit =
      window.window === "credits" && credits
        ? creditSnapshotValue(credits)
        : accountWindowCredit(window);
    const facts = {
      ...(window.tokens !== undefined ? { tokens: window.tokens } : {}),
      ...(window.spendUsd !== undefined ? { spendUsd: window.spendUsd } : {}),
      ...(window.limitUsd !== undefined ? { limitUsd: window.limitUsd } : {}),
      ...(windowCredit !== undefined ? { credit: windowCredit } : {}),
    };
    if (merged) {
      Object.assign(merged, facts, {
        usedPercent: merged.usedPercent ?? window.usedPercent,
        resetsAt: merged.resetsAt ?? window.resetsAt,
        windowMinutes: merged.windowMinutes ?? window.windowMinutes,
      });
      if (window.window === "credits" && windowCredit !== undefined) {
        creditValueEmbedded = true;
      }
      continue;
    }
    windowRows.push({
      key: window.window,
      label,
      kind: "window",
      ...(window.usedPercent !== undefined ? { usedPercent: window.usedPercent } : {}),
      ...(window.resetsAt !== undefined ? { resetsAt: window.resetsAt } : {}),
      ...(window.windowMinutes !== undefined ? { windowMinutes: window.windowMinutes } : {}),
      ...facts,
    });
    if (window.window === "credits" && windowCredit !== undefined) creditValueEmbedded = true;
  }

  const creditValue = credits
    ? creditSnapshotValue(credits)
    : creditWindow
      ? accountWindowCredit(creditWindow)
      : undefined;
  const creditRow: AccountRow[] =
    creditValue === undefined || creditValueEmbedded
      ? []
      : [
          {
            key: "credits",
            label: creditWindow?.label ?? "Credits",
            kind: "credits",
            credit: creditValue,
          },
        ];

  const periodRows = [...limitRows, ...windowRows].sort((a, b) =>
    a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }),
  );
  return { rows: [...periodRows, ...creditRow], daily };
}

function formattedUsedPercent(usedPercent: number): string {
  return `${usedPercent.toFixed(usedPercent >= 10 ? 0 : 1)}% used`;
}

function isCreditOnlyRow(row: AccountRow): boolean {
  return (
    row.credit !== undefined &&
    row.usedPercent === undefined &&
    row.resetsAt === undefined &&
    row.tokens === undefined &&
    row.spendUsd === undefined &&
    row.limitUsd === undefined
  );
}

/** The reading on the right of a row: a balance, a percentage, or nothing claimed. */
function accountRowValue(row: AccountRow): string | undefined {
  if (isCreditOnlyRow(row)) return row.credit;
  if (row.usedPercent !== undefined) return formattedUsedPercent(row.usedPercent);
  return row.kind === "limit" ? "Available" : undefined;
}

function AccountRowView({ row, nowMs }: { row: AccountRow; nowMs: number }) {
  const resetLabel = row.resetsAt ? formatResetDateTime(row.resetsAt) : null;
  const position = limitWindowPosition(row, nowMs);
  const value = accountRowValue(row);
  const metrics = [
    ...(row.tokens !== undefined ? [{ label: "Tokens", value: formatTokenCount(row.tokens) }] : []),
    ...(row.spendUsd !== undefined ? [{ label: "Spend", value: formatUsd(row.spendUsd) }] : []),
    ...(row.limitUsd !== undefined ? [{ label: "Limit", value: formatUsd(row.limitUsd) }] : []),
    ...(row.credit !== undefined && !isCreditOnlyRow(row)
      ? [{ label: "Credits", value: row.credit }]
      : []),
    ...(row.limit !== undefined
      ? [{ label: "Quota", value: row.limit.toLocaleString("en-US") }]
      : []),
    ...(row.remaining !== undefined
      ? [{ label: "Remaining", value: row.remaining.toLocaleString("en-US") }]
      : []),
    ...(row.retryAfterMs !== undefined
      ? [{ label: "Retry after", value: formatRetryAfter(row.retryAfterMs) }]
      : []),
  ];

  return (
    <div>
      <div className="mb-1.5 flex justify-between gap-3 text-xs">
        <span className="min-w-0 truncate text-foreground">{row.label}</span>
        {value !== undefined ? (
          <span className="shrink-0 font-mono tabular-nums text-muted-foreground">{value}</span>
        ) : null}
      </div>
      {row.usedPercent !== undefined ? (
        <div className="relative">
          {/*
           * The label reports the provider's figure verbatim; the bar is
           * clamped. `Progress` positions its indicator with
           * `translateX(-(100 - value)%)`, so an over-quota percentage
           * pushes the fill out of the clipped track and an account past
           * its allowance would read as an empty bar.
           */}
          <Progress
            value={Math.min(100, Math.max(0, row.usedPercent))}
            className="h-1"
            aria-label={`${row.label}: ${formattedUsedPercent(row.usedPercent)}`}
          />
          {position !== null ? (
            <span
              className="pointer-events-none absolute -inset-y-1 z-10 w-px bg-red-500 shadow-[0_0_2px_rgba(239,68,68,0.8)]"
              style={{ left: `${position}%`, transform: "translateX(-50%)" }}
              role="img"
              aria-label={`Current point in the ${row.label} period: ${position.toFixed(0)}%`}
              title={`Current point in the ${row.label} period: ${position.toFixed(0)}%`}
            />
          ) : null}
        </div>
      ) : null}
      {resetLabel ? (
        <div
          className="mt-1 text-right text-[11px] font-medium text-muted-foreground"
          title={new Date(row.resetsAt!).toLocaleString()}
        >
          Resets {resetLabel}
        </div>
      ) : null}
      {metrics.length > 0 ? (
        <div className="mt-2 grid grid-cols-2 gap-2">
          {metrics.map((metric) => (
            <Metric key={metric.label} label={metric.label} value={metric.value} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * The account's standing, drawn the same way for every provider.
 *
 * The clock ticks only while some row can actually be placed in its period:
 * an account whose windows carry no duration has nothing to advance, and
 * re-rendering the panel every minute to move nothing is waste. Usage
 * percentages deliberately stay out of the effect key so a fresh reading does
 * not restart the interval.
 */
function useAccountNow(rows: AccountRow[]): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const timedKey = JSON.stringify(
    rows
      .filter((row) => row.resetsAt !== undefined && windowDurationMinutes(row) !== null)
      .map((row) => [row.label, row.resetsAt ?? null, row.windowMinutes ?? null]),
  );

  useEffect(() => {
    if (timedKey === "[]") return;

    const updateClock = () => setNowMs(Date.now());
    updateClock();
    const interval = window.setInterval(updateClock, MINUTE_MS);
    return () => window.clearInterval(interval);
  }, [timedKey]);
  return nowMs;
}

function AccountSection({
  rows,
  daily,
  accountLabel,
  accountEmail,
}: {
  rows: AccountRow[];
  daily: DailyTokenPoint[];
  accountLabel?: string;
  accountEmail?: string;
}) {
  const nowMs = useAccountNow(rows);

  if (rows.length === 0 && daily.length === 0) return null;

  return (
    <div className="space-y-3 border-t border-border/60 pt-4">
      {rows.length > 0 ? (
        <section className="space-y-3" aria-label="Account usage">
          <div className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
            Account
            {accountLabel ? (
              <span className="break-words text-[10px] normal-case tracking-normal text-muted-foreground/70">
                {" "}
                ({accountLabel})
                {accountEmail && accountEmail !== accountLabel ? ` (${accountEmail})` : null}
              </span>
            ) : null}
          </div>
          {rows.map((row) => (
            <AccountRowView key={row.key} row={row} nowMs={nowMs} />
          ))}
        </section>
      ) : null}
      {daily.length > 0 ? <DailyTokenChart points={daily} /> : null}
    </div>
  );
}

/**
 * Account/quota rows without the session-shaped context section.
 *
 * The global settings panes read plan quota without a session, so they cannot
 * host `UsagePanel`. This keeps the exact row rendering — label, percentage,
 * reset time and period marker — that the information panel already uses.
 */
export function AccountQuotaList({
  account,
  rateLimits,
  credits,
}: {
  account?: NativeAgentAccountUsageWindow[];
  rateLimits?: AgentRateLimitWindow[];
  credits?: ContextUsageSnapshot["credits"];
}) {
  const { rows, daily } = buildAccountRows({ account, rateLimits, credits });
  const nowMs = useAccountNow(rows);
  if (rows.length === 0 && daily.length === 0) return null;
  return (
    <div className="space-y-3">
      {rows.map((row) => (
        <AccountRowView key={row.key} row={row} nowMs={nowMs} />
      ))}
      {daily.length > 0 ? <DailyTokenChart points={daily} /> : null}
    </div>
  );
}

export function UsagePanel({
  usage,
  modelId,
  rateLimits,
  accountLabel,
  accountEmail,
  planWindows,
  continuation,
}: {
  usage: AgentInfoUsageSnapshot | undefined;
  modelId: string | undefined;
  /**
   * The provider's own limit read, when it has one that outranks whatever the
   * usage snapshot carries. An empty array is authoritative: it means the
   * provider answered and reported no limits, which retires stale ones.
   */
  rateLimits?: AgentRateLimitWindow[];
  /**
   * The account the session runs on, which the limits belong to. It can
   * differ from the machine's default account until the session next idles.
   */
  accountLabel?: string;
  /** That account's email, shown after a label that does not already say it. */
  accountEmail?: string;
  /**
   * The account's plan windows from the machine's own plan-usage read, for a
   * session whose provider does not report them (a coordinator conversation).
   */
  planWindows?: NativeAgentAccountUsageWindow[];
  /**
   * The session's platform and state, for explaining the next continuation.
   * Absent where the panel is not describing one live conversation.
   */
  continuation?: {
    provider: AgentPlatform | undefined;
    running: boolean;
    canCompact: boolean;
    resolvedModelId?: string;
    nowMs?: number;
  };
}) {
  const displayedRateLimits = rateLimits ?? usage?.rateLimits;
  const reportedModelId = usage?.modelId ?? modelId;
  const { rows: accountRows, daily: dailyTokens } = buildAccountRows({
    account: planWindows ? [...(usage?.account ?? []), ...planWindows] : usage?.account,
    rateLimits: displayedRateLimits,
    credits: usage?.credits,
  });
  const account =
    accountRows.length > 0 || dailyTokens.length > 0 ? (
      <AccountSection
        rows={accountRows}
        daily={dailyTokens}
        accountLabel={accountLabel}
        accountEmail={accountEmail}
      />
    ) : null;

  const continuationSection = continuation ? (
    <ContinuationExplanation
      {...continuation}
      turns={usage?.turns}
      selectedModelId={modelId}
      contextCompacted={usage?.contextCompacted}
      contextTokens={usage?.occupancyUnknown || usage?.estimated ? undefined : usage?.usedTokens}
    />
  ) : null;

  if (!usage) {
    if (account) {
      return (
        <div className="space-y-4">
          {account}
          {continuationSection}
          <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3 text-[10px] text-muted-foreground">
            <span
              className={cn("truncate", !reportedModelId && "text-[11px] font-medium")}
              title={reportedModelId}
            >
              {reportedModelId ?? "Model unavailable"}
            </span>
            <span className="shrink-0 text-[11px] font-medium">Provider reported</span>
          </div>
        </div>
      );
    }
    const empty = (
      <div className="rounded-lg border border-dashed border-border/70 px-4 py-5 text-sm text-muted-foreground">
        Usage will appear after this session reports its first token snapshot.
      </div>
    );
    return continuationSection ? (
      <div className="space-y-4">
        {empty}
        {continuationSection}
      </div>
    ) : (
      empty
    );
  }

  const subagentSpend = latestSubagentSpend(usage.turns);
  const used = Math.max(0, usage.usedTokens);
  const contextWindow =
    !usage.occupancyUnknown &&
    usage.totalTokens !== undefined &&
    Number.isFinite(usage.totalTokens) &&
    usage.percentUsed !== undefined &&
    Number.isFinite(usage.percentUsed)
      ? {
          total: Math.max(0, usage.totalTokens),
          percentUsed: usage.percentUsed,
          remaining: Math.max(0, Math.max(0, usage.totalTokens) - used),
        }
      : null;

  return (
    <div className="space-y-4">
      {contextWindow ? (
        <div>
          <div className="mb-2 flex items-end justify-between gap-3">
            <div>
              <div className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
                Context
              </div>
              <div className="mt-1 font-mono text-xl tabular-nums text-foreground">
                {contextWindow.percentUsed.toFixed(contextWindow.percentUsed >= 10 ? 0 : 1)}%
              </div>
            </div>
            <div className="text-right font-mono text-xs tabular-nums text-muted-foreground">
              <div>
                {formatTokenCount(used)} / {formatTokenCount(contextWindow.total)}
              </div>
              <div>{formatTokenCount(contextWindow.remaining)} available</div>
            </div>
          </div>
          <Progress
            value={contextWindow.percentUsed}
            aria-label={`${contextWindow.percentUsed.toFixed(0)} percent of context used`}
            className="h-1.5"
          />
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-x-3 gap-y-4">
        {usage.inputTokens !== undefined ? (
          <Metric label="Input" value={formatTokenCount(usage.inputTokens)} />
        ) : null}
        {usage.outputTokens !== undefined ? (
          <Metric label="Output" value={formatTokenCount(usage.outputTokens)} />
        ) : null}
        {usage.cacheReadTokens !== undefined ? (
          <Metric label="Cache read" value={formatTokenCount(usage.cacheReadTokens)} />
        ) : null}
        {usage.cacheWriteTokens !== undefined ? (
          <Metric label="Cache write" value={formatTokenCount(usage.cacheWriteTokens)} />
        ) : null}
        {usage.reasoningTokens !== undefined ? (
          <Metric label="Reasoning" value={formatTokenCount(usage.reasoningTokens)} />
        ) : null}
        {usage.sessionTokens !== undefined ? (
          <Metric label="Session" value={formatTokenCount(usage.sessionTokens)} />
        ) : null}
        {usage.costUsd !== undefined ? (
          <Metric
            label="Cost"
            value={<CostAmount amount={formatUsd(usage.costUsd)} source={usage.costSource} />}
          />
        ) : null}
        {usage.durationMs !== undefined ? (
          <Metric label="Elapsed" value={formatDuration(usage.durationMs)} />
        ) : null}
        {subagentSpend ? (
          <Metric label="Sub-agents" value={subagentSpend.value} detail={subagentSpend.detail} />
        ) : null}
        {usage.permissionDenials !== undefined ? (
          <Metric
            label="Denied"
            value={String(usage.permissionDenials)}
            detail="tool permissions"
          />
        ) : null}
      </div>

      {continuationSection}

      {/*
       * Account standing sits below the session's own counters: the context
       * window is what the user is spending right now, the account is the
       * ceiling it is spent against.
       */}
      {account}

      <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3 text-[10px] text-muted-foreground">
        <span
          className={cn("truncate", !reportedModelId && "text-[11px] font-medium")}
          title={reportedModelId}
        >
          {reportedModelId ?? "Model unavailable"}
        </span>
        <span className="shrink-0 text-[11px] font-medium">
          {usage.estimated ? "Estimated" : "Provider reported"}
        </span>
      </div>
    </div>
  );
}

/**
 * What the newest turn that attributes sub-agent spend says sub-agents cost:
 * a dollar figure when the provider reports one, else their tokens. Only one
 * turn is described, since the retained turns are a bounded tail and a sum
 * over them would read as a session total it is not.
 */
function latestSubagentSpend(
  turns: AgentInfoUsageSnapshot["turns"],
): { value: string; detail: string } | undefined {
  const turn = turns
    ?.slice()
    .reverse()
    .find((candidate) => candidate.subagentCostUsd !== undefined || candidate.subagentTokens);
  if (!turn) return undefined;
  const input = turn.subagentTokens?.input;
  const output = turn.subagentTokens?.output;
  const tokens = [
    ...(input !== undefined ? [`${formatTokenCount(input)} in`] : []),
    ...(output !== undefined ? [`${formatTokenCount(output)} out`] : []),
  ].join(" / ");
  if (turn.subagentCostUsd !== undefined) {
    return {
      value: formatUsd(turn.subagentCostUsd),
      detail: tokens ? `last turn · ${tokens}` : "last turn",
    };
  }
  return tokens ? { value: tokens, detail: "last turn" } : undefined;
}

const INTERACTION_KIND_LABELS: Record<string, string> = {
  question: "questions",
  "plan-approval": "plan approvals",
  "command-approval": "command approvals",
  "file-approval": "file approvals",
  permission: "permission requests",
  "mcp-form": "MCP forms",
  "mcp-url": "MCP sign-in links",
  elicitation: "dialogs",
  "terminal-selection": "terminal selections",
};

/**
 * What this agent can stop and ask for.
 *
 * The empty case is the reason this exists: an agent that never asks is
 * indistinguishable, from an empty pending list, from one whose questions are
 * failing to arrive. Saying so is the difference between "nothing to do" and
 * "something is wrong". Absent — rather than empty — means the platform did not
 * report, and nothing is claimed.
 */
export function AgentInteractionCapability({
  kinds,
  providerLabel,
}: {
  kinds: string[] | undefined;
  providerLabel: string;
}) {
  if (kinds === undefined) return null;
  return (
    <div className="mt-3 border-t border-border/60 pt-3">
      <div className="text-[11px] font-medium uppercase tracking-[0.16em] text-muted-foreground">
        Approvals
      </div>
      <div className="mt-1 text-xs leading-relaxed text-muted-foreground">
        {kinds.length === 0
          ? `${providerLabel} never stops to ask — it has no approval surface.`
          : `${providerLabel} can ask for ${kinds
              .map((kind) => INTERACTION_KIND_LABELS[kind] ?? kind)
              .join(", ")}.`}
      </div>
    </div>
  );
}

const MCP_STATUS_DOT: Record<NativeAgentMcpServer["status"], string> = {
  connected: "bg-emerald-500",
  connecting: "bg-amber-500",
  failed: "bg-destructive",
  "needs-auth": "bg-amber-500",
  disabled: "bg-muted-foreground/50",
  unknown: "bg-muted-foreground/50",
};

/**
 * Adapters list actions in their own order, so rank them here: a signed-out or
 * disabled server is better served by the action that actually unblocks it than
 * by a reconnect that would fail the same way again, and `disable` is last
 * because it takes a working server away.
 */
const MCP_ACTION_ORDER = ["sign-in", "enable", "reconnect", "disable"] as const;

function orderedMcpActions(server: NativeAgentMcpServer): NativeAgentMcpServerAction[] {
  // The list arrives over the bridge wire; a provider that omits it entirely
  // means "no actions", not a crash on every row.
  const advertised = Array.isArray(server.actions) ? server.actions : [];
  return MCP_ACTION_ORDER.filter((action) => advertised.includes(action));
}

/**
 * The action a click on the server row itself performs.
 *
 * `disable` is deliberately excluded: OpenCode offers it as the *only* action
 * on a connected server, and a row whose visible text is just a name and a tool
 * count must not tear down a working connection on a stray click. It stays
 * reachable as an explicitly labelled button instead.
 */
function primaryMcpAction(server: NativeAgentMcpServer): NativeAgentMcpServerAction | null {
  return orderedMcpActions(server).find((action) => action !== "disable") ?? null;
}

function mcpActionLabel(action: NativeAgentMcpServerAction): string {
  return action.replaceAll("-", " ");
}

/**
 * One MCP server: an informational region that doubles as the primary control,
 * plus a labelled button for every remaining action.
 *
 * The region is only a button when there is a primary action to run; Cursor
 * publishes no actions at all, and rendering those rows as disabled buttons
 * greyed out healthy servers.
 */
function McpServerRow({
  server,
  busyAction,
  onAction,
  onManage,
}: {
  server: NativeAgentMcpServer;
  busyAction: string | null;
  onAction: (server: NativeAgentMcpServer, action: NativeAgentMcpServerAction) => void;
  onManage?: (server: NativeAgentMcpServer) => void;
}) {
  const nameId = useId();
  const actions = orderedMcpActions(server);
  const primary = primaryMcpAction(server);
  const secondary = actions.filter((action) => action !== primary);
  const busy = busyAction !== null;
  // Exact keys rather than a prefix test, so `github` does not read `github-2`'s
  // pending action as its own.
  const pending = actions.some((action) => busyAction === `mcp-${server.id}-${action}`);
  const status = server.status.replaceAll("-", " ");
  // A connected server that reports no inventory is unknown, not empty: OpenCode
  // never sends `toolCount`, and rendering `0` there would be a claim, not a gap.
  const detail = pending
    ? "…"
    : server.status === "connected"
      ? (server.toolCount?.toString() ?? "—")
      : status;
  const title = [
    `${server.name} · ${status}`,
    server.error,
    primary ? `click to ${mcpActionLabel(primary)}` : undefined,
  ]
    .filter(Boolean)
    .join(" — ");
  const summary = (
    <>
      <span
        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", MCP_STATUS_DOT[server.status])}
        aria-hidden="true"
      />
      <span id={nameId} className="truncate text-foreground">
        {server.name}
      </span>
      <span className="ml-auto shrink-0 font-mono tabular-nums text-muted-foreground">
        {detail}
      </span>
    </>
  );
  const summaryClassName = "flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1 text-left";
  return (
    <div className="flex flex-col">
      <div className="flex items-center gap-1 pr-2.5">
        {primary ? (
          <button
            type="button"
            disabled={busy}
            title={title}
            className={cn(
              summaryClassName,
              "transition-colors hover:bg-muted/50 focus-hairline disabled:opacity-60 disabled:hover:bg-transparent",
            )}
            onClick={() => onAction(server, primary)}
          >
            {summary}
          </button>
        ) : (
          <div className={summaryClassName} title={title}>
            {summary}
          </div>
        )}
        {secondary.map((action) => (
          <button
            key={action}
            type="button"
            disabled={busy}
            aria-label={`${mcpActionLabel(action)} ${server.name}`}
            className="shrink-0 rounded border border-border/60 px-1.5 py-0.5 text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-hairline disabled:opacity-60 disabled:hover:bg-transparent"
            onClick={() => onAction(server, action)}
          >
            {mcpActionLabel(action)}
          </button>
        ))}
        {/* Orkestrator's own server is not user configuration. */}
        {onManage && server.scope !== "orkestrator" ? (
          <button
            type="button"
            // Named by what it opens and described by the row's server name,
            // so the name itself stays unique to the row's runtime controls.
            aria-label="Saved configuration"
            aria-describedby={nameId}
            title="Edit this server's saved configuration"
            className="shrink-0 rounded px-1.5 py-0.5 text-blue-300 underline-offset-2 hover:underline focus-hairline"
            onClick={() => onManage(server)}
          >
            Config
          </button>
        ) : null}
      </div>
      {server.error ? (
        <p className="break-words px-2.5 pb-1 pl-6 text-failure">{server.error}</p>
      ) : null}
      {server.hint ? (
        <p className="break-words px-2.5 pb-1 pl-6 text-muted-foreground">{server.hint}</p>
      ) : null}
    </div>
  );
}

/**
 * MCP inventory as a single "Tools N" line that expands into a dense list.
 *
 * A session can carry hundreds of tools across a dozen servers; rendering one
 * card per server pushed everything else in the popover below the fold. The
 * collapsed line keeps the total visible, and still surfaces how many servers
 * are not connected so a failed server is not hidden by the collapse.
 */
export function McpServersPanel({
  servers,
  busyAction,
  onAction,
  onManageServer,
}: {
  servers: NativeAgentMcpServer[];
  busyAction: string | null;
  onAction: (server: NativeAgentMcpServer, action: NativeAgentMcpServerAction) => void;
  /** Opens saved-configuration management for one row; runtime actions never edit files. */
  onManageServer?: (server: NativeAgentMcpServer) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (servers.length === 0) return null;
  // Only servers that actually report an inventory contribute. When none does,
  // the total is unknown and saying `Tools 0` would be wrong rather than empty.
  const counted = servers.filter((server) => server.toolCount !== undefined);
  const toolTotal = counted.reduce((total, server) => total + (server.toolCount ?? 0), 0);
  const unhealthy = servers.filter(
    (server) => server.status === "failed" || server.status === "needs-auth",
  ).length;
  return (
    <div
      className="rounded-md border border-border/60 bg-muted/20 text-xs"
      aria-label="MCP servers"
    >
      <button
        type="button"
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left transition-colors hover:bg-muted/40 focus-hairline"
        aria-expanded={expanded}
        onClick={() => setExpanded((value) => !value)}
      >
        <ChevronRight
          className={cn(
            "h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform",
            expanded && "rotate-90",
          )}
          aria-hidden="true"
        />
        <span className="font-medium text-foreground">
          Tools {counted.length === 0 ? "—" : toolTotal}
        </span>
        <span className="ml-auto text-muted-foreground">
          {formatCount(servers.length, "server")}
          {unhealthy > 0 ? <span className="text-failure"> · {unhealthy} down</span> : null}
        </span>
      </button>
      {expanded ? (
        <div className="border-t border-border/60 py-1">
          {servers.map((server) => (
            <McpServerRow
              key={server.id}
              server={server}
              busyAction={busyAction}
              onAction={onAction}
              onManage={onManageServer}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * How this client reaches the environment's node (command-nodes.md,
 * "Showing the connection path"): directly to the leaf, or relayed through
 * the command node, with the route in use and the node it belongs to.
 */
export function ConnectionPathPanel({
  path,
  boundMachineName,
}: {
  /** Set for another node shown in the window's tree; absent for this client's own node. */
  path: WorkspaceConnectionPath | null;
  /** Shown for an environment on the node this client is connected to. */
  boundMachineName: string | null;
}) {
  if (!path && !boundMachineName) return null;
  const route = path?.routeKind === "ssh" ? "SSH" : path?.routeKind === "https" ? "HTTPS" : null;
  const text = !path
    ? `On ${boundMachineName}, the node this client is connected to.`
    : path.path === "direct"
      ? `Direct to ${path.nodeName}${route ? ` over ${route}` : ""}.`
      : `Relayed through ${path.via ?? "the command node"}, which reaches ${path.nodeName}${
          route ? ` over ${route}` : ""
        }.`;
  return (
    <div
      className="mb-4 rounded-lg border border-border/60 px-3 py-2 text-xs"
      data-testid="connection-path"
      data-path={path?.path ?? "this-node"}
    >
      <div className="text-[11px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
        Connection
      </div>
      <div className="mt-1 text-foreground">{text}</div>
    </div>
  );
}

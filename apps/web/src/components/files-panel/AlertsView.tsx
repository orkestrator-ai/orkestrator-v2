import {
  CalendarClock,
  CircleAlert,
  CircleCheck,
  CircleHelp,
  MessageCircleQuestion,
  Repeat,
  Trash2,
  Unplug,
  UserRoundX,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { SegmentedSelector } from "@/components/ui/segmented-selector";
import { Skeleton } from "@/components/ui/skeleton";
import { useMinuteClock } from "@/hooks/useMinuteClock";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { activateAlert } from "@/lib/alert-navigation";
import { removeAlert } from "@/lib/automation-alerts";
import {
  ATTENTION_FILTERS,
  isOutstanding,
  rowsForFilter,
  type AttentionFilter,
} from "@/lib/attention-list";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import { cn } from "@/lib/utils";
import { useAlertsFilterStore } from "@/stores/alertsFilterStore";
import { removable, useAlertsStore, type WindowAlert } from "@/stores/alertsStore";
import { useFilesPanelChromeStore } from "@/stores/filesPanelChromeStore";

/** What each filter is called, and what it says when it has nothing. */
const FILTERS: Record<AttentionFilter, { label: string; outstanding: string; empty: string }> = {
  "needs-you": { label: "Needs you", outstanding: "Needs you", empty: "Nothing needs you" },
  questions: { label: "Questions", outstanding: "Needs you", empty: "No open questions" },
  failures: { label: "Failures", outstanding: "Needs you", empty: "No failures" },
  accounts: {
    label: "Accounts",
    outstanding: "Needs you",
    empty: "No accounts need signing in",
  },
  automations: {
    label: "Automations",
    outstanding: "Needs you",
    empty: "Nothing from your automations",
  },
  finished: {
    label: "Finished",
    outstanding: "Not viewed yet",
    empty: "No finished work to view",
  },
};

const icons = {
  question: MessageCircleQuestion,
  error: CircleAlert,
  account: UserRoundX,
  automation: CalendarClock,
  finished: CircleCheck,
  deletion: Trash2,
  coordinator: Repeat,
};

function AlertRow({
  row,
  mobile,
  unavailable,
}: {
  row: WindowAlert;
  mobile: boolean;
  unavailable: boolean;
}) {
  const now = useMinuteClock();
  const Icon = icons[row.target.kind];
  // A question is listed until it is answered: dismissing it would only hide who waits.
  const canRemove = removable(row);
  const remove = () => canRemove && removeAlert(row);
  const context = [row.machine, row.subtitle].filter(Boolean).join(" · ");
  const timestamp = new Date(row.at);
  // Finished work is news, not a request: it is never in the colour of one.
  const tone = !isOutstanding(row)
    ? "text-zinc-400"
    : row.target.kind === "finished"
      ? "text-foreground"
      : "text-amber-400";
  return (
    <button
      type="button"
      className="focus-hairline flex w-full items-start gap-2.5 rounded-lg px-2 py-2.5 text-left hover:bg-white/5"
      title={`${context} — ${row.title}\n${timestamp.toLocaleString()}\n${canRemove ? "Right-click to remove" : "Listed until it is answered"}`}
      onClick={() => {
        if (mobile) useFilesPanelChromeStore.getState().closePanel();
        activateAlert(row);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        remove();
      }}
      onKeyDown={(event) => {
        if (event.key === "Delete") {
          event.preventDefault();
          remove();
        }
      }}
    >
      <Icon
        aria-hidden
        className={cn("mt-0.5 size-4 shrink-0", isOutstanding(row) ? tone : "text-zinc-500")}
      />
      <span className="min-w-0 flex-1">
        <span className={cn("block truncate text-[13px] font-medium", tone)}>{row.title}</span>
        <span className="mt-0.5 block truncate text-xs text-muted-foreground">{context}</span>
        {unavailable && (
          <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
            <Unplug aria-hidden className="size-3 shrink-0" />
            Machine unavailable
          </span>
        )}
      </span>
      <time
        dateTime={timestamp.toISOString()}
        className="mt-0.5 shrink-0 text-[10px] tabular-nums text-muted-foreground"
      >
        {timestamp.toDateString() === now.toDateString()
          ? timestamp.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })
          : timestamp.toLocaleDateString(undefined, { day: "numeric", month: "short" })}
      </time>
    </button>
  );
}

/** One name, or how many there are. */
function named(names: string[], plural: string) {
  return names.length === 1 ? names[0]! : `${names.length} ${plural}`;
}

/** What this filter could not read, or shows only as last reported. */
function ReadNotices({
  failedEnvironments,
  failedAccounts,
  failedAutomations,
  failedDeletions,
  failedCoordinators,
  partial,
  unavailable,
}: {
  failedEnvironments: string[];
  failedAccounts: string[];
  failedAutomations: string[];
  failedDeletions: string[];
  failedCoordinators: string[];
  partial: string[];
  unavailable: string[];
}) {
  const failed =
    failedEnvironments.length > 0 ||
    failedAccounts.length > 0 ||
    failedAutomations.length > 0 ||
    failedDeletions.length > 0 ||
    failedCoordinators.length > 0;
  return (
    <>
      {failed && (
        <div
          role="alert"
          className="mx-2 mt-3 space-y-2 rounded-lg border border-border/70 px-3 py-2.5 text-xs text-muted-foreground"
        >
          {failedEnvironments.length > 0 && (
            <p>
              Could not read environments for {named(failedEnvironments, "projects")}. Their alerts
              are not shown.
            </p>
          )}
          {failedAccounts.length > 0 && (
            <p>Could not check every account on {named(failedAccounts, "machines")}.</p>
          )}
          {failedAutomations.length > 0 && (
            <p>Could not read automations on {named(failedAutomations, "machines")}.</p>
          )}
          {failedDeletions.length > 0 && (
            <p>Could not check for unfinished deletions on {named(failedDeletions, "machines")}.</p>
          )}
          {failedCoordinators.length > 0 && (
            <p>
              Could not check for stopped coordinators on {named(failedCoordinators, "machines")}.
            </p>
          )}
          <Button
            size="sm"
            variant="outline"
            onClick={() => useAlertsStore.getState().retryReads()}
          >
            Retry
          </Button>
        </div>
      )}
      {partial.length > 0 && (
        <p
          role="note"
          className="mx-2 mt-3 rounded-lg border border-border/70 px-3 py-2.5 text-xs text-muted-foreground"
        >
          {named(partial, "machines")} {partial.length === 1 ? "has" : "have"} more environments
          than are read here. Some alerts may be missing.
        </p>
      )}
      {unavailable.length > 0 && (
        <p
          role="note"
          className="mx-2 mt-3 flex items-start gap-2 rounded-lg border border-border/70 px-3 py-2.5 text-xs text-muted-foreground"
        >
          <Unplug aria-hidden className="mt-px size-3.5 shrink-0" />
          {named(unavailable, "machines")} {unavailable.length === 1 ? "is" : "are"} unavailable.
          The last known alerts are shown.
        </p>
      )}
    </>
  );
}

function AlertsFilterBar({
  filter,
  onChange,
}: {
  filter: AttentionFilter;
  onChange: (filter: AttentionFilter) => void;
}) {
  const counts = useAlertsStore((state) => state.counts);
  return (
    <SegmentedSelector
      ariaLabel="Filter alerts"
      value={filter}
      onValueChange={onChange}
      className="mx-2 mt-2 flex shrink-0 flex-wrap gap-0.5"
      buttonClassName="h-7 grow gap-1 px-2 text-xs"
      options={ATTENTION_FILTERS.map((value) => ({
        value,
        label: (
          <>
            {FILTERS[value].label}{" "}
            <span
              className={cn("tabular-nums", filter !== value && !counts[value] && "opacity-60")}
            >
              {counts[value]}
            </span>
          </>
        ),
      }))}
    />
  );
}

/**
 * Everything that needs the user, and the finished work they have not viewed,
 * one kind at a time. The list, its counts and what "needs you" means come
 * from `@/lib/attention-list`.
 */
export function AlertsView() {
  const rows = useAlertsStore((state) => state.rows);
  const reads = useAlertsStore((state) => state.reads);
  const filter = useAlertsFilterStore((state) => state.filter);
  const setFilter = useAlertsFilterStore((state) => state.setFilter);
  const mobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const visible = rowsForFilter(rows, filter);
  const { label, outstanding, empty } = FILTERS[filter];
  const environments =
    filter === "accounts" || filter === "automations" ? null : reads.environments;
  const accounts = filter === "accounts" || filter === "needs-you" ? reads.accounts : null;
  const automations =
    filter === "automations" || filter === "needs-you" ? reads.automations : undefined;
  const deletions = filter === "failures" || filter === "needs-you" ? reads.deletions : undefined;
  const coordinators =
    filter === "failures" || filter === "needs-you" ? reads.coordinators : undefined;
  const loading =
    !!environments?.loading ||
    !!accounts?.loading ||
    !!automations?.loading ||
    !!deletions?.loading ||
    !!coordinators?.loading;
  const failedEnvironments = environments?.failed ?? [];
  const failedAccounts = accounts?.failed ?? [];
  const failedAutomations = automations?.failed ?? [];
  const failedDeletions = deletions?.failed ?? [];
  const failedCoordinators = coordinators?.failed ?? [];
  const partial = environments?.partial ?? [];
  const incomplete =
    failedEnvironments.length > 0 ||
    failedAccounts.length > 0 ||
    failedAutomations.length > 0 ||
    failedDeletions.length > 0 ||
    failedCoordinators.length > 0;
  const unavailable = new Set<string | null>(reads.unavailable.map(({ nodeId }) => nodeId));
  // A machine the user switched off is mentioned only where it has something listed.
  const missing = reads.unavailable.filter(
    ({ nodeId, disabled }) => !disabled || visible.some((row) => row.nodeId === nodeId),
  );
  const sections = [
    { heading: outstanding, items: visible.filter(isOutstanding) },
    { heading: "Earlier", items: visible.filter((row) => !isOutstanding(row)) },
  ];
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <AlertsFilterBar filter={filter} onChange={setFilter} />
      <div
        role="region"
        aria-label={`Alerts: ${label}`}
        className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
      >
        <ReadNotices
          failedEnvironments={failedEnvironments}
          failedAccounts={failedAccounts}
          failedAutomations={failedAutomations}
          failedDeletions={failedDeletions}
          failedCoordinators={failedCoordinators}
          partial={partial}
          unavailable={missing.map(({ name }) => name)}
        />
        {visible.length === 0 && loading && (
          <div role="status" aria-label="Loading alerts" className="space-y-4 px-2 pt-4">
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        )}
        {visible.length === 0 && !loading && (
          <div className="flex flex-col items-center gap-2 px-4 py-10 text-center text-sm text-muted-foreground">
            {incomplete || partial.length > 0 || missing.length > 0 ? (
              <>
                <CircleHelp className="size-7 opacity-50" aria-hidden />
                {incomplete
                  ? "Some alerts could not be checked"
                  : partial.length > 0
                    ? `${empty} in the environments that were read`
                    : `${empty} on the machines that are connected`}
              </>
            ) : (
              <>
                <CircleCheck className="size-7 opacity-50" aria-hidden />
                {empty}
              </>
            )}
          </div>
        )}
        {sections.map(
          ({ heading, items }) =>
            items.length > 0 && (
              <section
                key={heading}
                aria-label={heading}
                className="pt-3 [&+section]:mt-2 [&+section]:border-t [&+section]:border-border/70"
              >
                <h3 className="mb-1 px-2 text-xs font-semibold text-foreground">{heading}</h3>
                {items.map((row) => (
                  <AlertRow
                    key={row.id}
                    row={row}
                    mobile={mobile}
                    unavailable={unavailable.has(row.nodeId)}
                  />
                ))}
              </section>
            ),
        )}
      </div>
    </div>
  );
}

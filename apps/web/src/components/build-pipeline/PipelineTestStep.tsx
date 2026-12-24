import { useState } from "react";
import {
  CHANGE_TEST_SOURCE_LABELS,
  changeTestSizeText,
  countChangeTests,
  isPreExistingChangeTestFailure,
  isSkippedTestFile,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { formatTestDuration } from "@/components/review/validation-test-tree";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

/** Entries shown before the reader asks for the rest; a list can hold 1,500. */
const VISIBLE_ENTRIES = 40;

interface EntryStatus {
  text: string;
  tone: string;
  /** Entries that need the reader come first. */
  order: number;
}

function entryStatus(item: ChangeTestItem): EntryStatus {
  if (isPreExistingChangeTestFailure(item)) {
    return { text: "already broken", tone: "text-amber-500", order: 2 };
  }
  switch (item.status) {
    case "failed":
      return { text: "failed", tone: "text-failure", order: 0 };
    case "unfinished":
      return { text: "not finished", tone: "text-failure", order: 1 };
    case "pending":
      return { text: "not run yet", tone: "text-muted-foreground", order: 3 };
    case "skipped":
      return isSkippedTestFile(item)
        ? { text: "skipped itself", tone: "text-failure", order: 1 }
        : { text: "not needed", tone: "text-muted-foreground", order: 4 };
    case "passed":
      return { text: "passed", tone: "text-success", order: 5 };
  }
}

function resultFacts(state: ChangeTestState): string {
  const counts = countChangeTests(state);
  return [
    `${counts.passed} passed`,
    counts.failed ? `${counts.failed} failed` : "",
    counts.preExisting ? `${counts.preExisting} already broken` : "",
    counts.skipped ? `${counts.skipped} not needed` : "",
    counts.unsettled ? `${counts.unsettled} without a result` : "",
    counts.addedByOrkestrator ? `${counts.addedByOrkestrator} added by Orkestrator` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function TestEntry({
  item,
  status,
  coveredBy,
}: {
  item: ChangeTestItem;
  status: EntryStatus;
  coveredBy: string | undefined;
}) {
  const ran = item.attempts && item.attempts > 1 ? `Ran ${item.attempts} times` : "";
  return (
    <li className="grid grid-cols-[6.5rem_minmax(0,1fr)_auto] gap-x-3 py-1.5">
      <span className={cn("font-medium", status.tone)}>{status.text}</span>
      <div className="min-w-0">
        <code className="break-all">{item.target}</code>
        <p className="break-words text-muted-foreground">
          {CHANGE_TEST_SOURCE_LABELS[item.addedBy]}: {item.reason}
        </p>
        {item.rerunReason ? (
          <p className="break-words text-muted-foreground">
            {ran ? `${ran}: ` : "Runs again: "}
            {item.rerunReason}
          </p>
        ) : null}
        {coveredBy ? (
          <p className="break-words text-muted-foreground">Runs as part of {coveredBy}</p>
        ) : null}
        {item.detail ? (
          <p
            className={cn(
              "break-words whitespace-pre-wrap",
              item.status === "failed" || item.status === "unfinished" || isSkippedTestFile(item)
                ? "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {item.detail}
          </p>
        ) : null}
      </div>
      <span className="text-muted-foreground tabular-nums">
        {item.durationMs ? formatTestDuration(item.durationMs) : ""}
      </span>
    </li>
  );
}

function Notes({ title, entries }: { title: string; entries: readonly string[] }) {
  if (entries.length === 0) return null;
  return (
    <section aria-label={title}>
      <h4 className="text-xs font-semibold">{title}</h4>
      <ul className="mt-1 space-y-1 text-muted-foreground">
        {entries.map((entry) => (
          <li key={entry} className="break-words">
            {entry}
          </li>
        ))}
      </ul>
    </section>
  );
}

/**
 * The checked test list of a build or Multi Review that tests after its fixes: how long it is
 * and why, what each entry did, and what nothing on it covers. A projection of
 * the backend's record; nothing here decides what runs.
 */
export function PipelineTestStep({ state }: { state: ChangeTestState }) {
  const [showAll, setShowAll] = useState(false);
  const targets = new Map(state.items.map((item) => [item.id, item.target]));
  const entries = state.items
    .map((item) => ({ item, status: entryStatus(item) }))
    .sort((a, b) => a.status.order - b.status.order);
  const visible = showAll ? entries : entries.slice(0, VISIBLE_ENTRIES);
  const repeated = state.runs.filter((run) => run.reason);
  return (
    <div
      data-testid="pipeline-test-list"
      className="mb-4 flex flex-col gap-3 text-xs leading-relaxed"
    >
      <div>
        <h3 className="text-sm font-semibold">{changeTestSizeText(state)}</h3>
        {state.items.length > 0 ? (
          <p className="text-muted-foreground">{resultFacts(state)}</p>
        ) : null}
      </div>
      {state.listProblem ? <p className="break-words text-failure">{state.listProblem}</p> : null}
      <Notes title="Why this list" entries={state.notes} />
      {visible.length > 0 ? (
        <section aria-label="Tests and checks">
          <h4 className="text-xs font-semibold">Tests and checks</h4>
          <ul className="mt-1 divide-y divide-divider">
            {visible.map(({ item, status }) => (
              <TestEntry
                key={item.id}
                item={item}
                status={status}
                coveredBy={item.coveredBy ? targets.get(item.coveredBy) : undefined}
              />
            ))}
          </ul>
          {entries.length > VISIBLE_ENTRIES ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mt-1 h-7 px-2 text-xs"
              aria-expanded={showAll}
              onClick={() => setShowAll(!showAll)}
            >
              {showAll ? "Show fewer" : `Show all ${entries.length}`}
            </Button>
          ) : null}
        </section>
      ) : null}
      <Notes title="Not covered" entries={state.notCovered} />
      <Notes
        title="Why it ran more than once"
        entries={repeated.map(
          (run) =>
            `${new Date(run.startedAt).toLocaleString()}, ${run.items} ${run.items === 1 ? "entry" : "entries"}: ${run.reason}`,
        )}
      />
    </div>
  );
}

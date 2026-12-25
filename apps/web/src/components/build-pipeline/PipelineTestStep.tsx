import { useId, useMemo, useState, type FormEvent } from "react";
import {
  canAcceptChangeTest,
  CHANGE_TEST_LIMITS,
  CHANGE_TEST_SOURCE_LABELS,
  changeTestResultKey,
  changeTestSizeText,
  countChangeTests,
  isPreExistingChangeTestFailure,
  isRefusedTicketCheck,
  isSkippedTestFile,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import {
  NO_TEST_RESULT_YET,
  noTestsReason,
  ranNoTests,
  ranWithoutTests,
  testCommandCountText,
  testCommandResults,
  testResults,
  type RecordedTestRun,
  type TestCommandResult,
} from "@orkestrator/protocol/test-results";
import { formatTestDuration } from "@/components/review/validation-test-tree";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { TestResultsSummary } from "./TestResultsSummary";
import { hasTestResults } from "./test-results-view";

/** Entries shown before the reader asks for the rest; a list can hold 1,500. */
const VISIBLE_ENTRIES = 40;

interface EntryStatus {
  text: string;
  tone: string;
  /** Entries that need the reader come first. */
  order: number;
}

/**
 * Records that the user accepts one entry, with the result they were shown;
 * resolves to an error message, or null.
 */
export type AcceptTest = (
  itemId: string,
  reason: string,
  resultKey: string,
) => Promise<string | null>;

function entryStatus(item: ChangeTestItem, result: TestCommandResult | undefined): EntryStatus {
  if (item.accepted) return { text: "accepted", tone: "text-amber-500", order: 2 };
  if (isPreExistingChangeTestFailure(item)) {
    return { text: "already broken", tone: "text-amber-500", order: 2 };
  }
  // One command settles many files, whose own results say more than its count.
  const empty = item.kind === "command" && result !== undefined && ranWithoutTests(result) === true;
  switch (item.status) {
    case "failed":
      return { text: empty ? "ran no tests" : "failed", tone: "text-failure", order: 0 };
    case "unfinished":
      if (isRefusedTicketCheck(item)) {
        return { text: "waits for you", tone: "text-amber-300", order: 1 };
      }
      if (item.machineProblem) {
        return { text: "machine problem", tone: "text-failure", order: 1 };
      }
      return { text: "not finished", tone: "text-failure", order: 1 };
    case "pending":
      return { text: "not run yet", tone: "text-muted-foreground", order: 3 };
    case "skipped":
      return isSkippedTestFile(item)
        ? { text: "skipped itself", tone: "text-failure", order: 1 }
        : { text: "not needed", tone: "text-muted-foreground", order: 4 };
    case "passed":
      return item.kind !== "check" && result && ranWithoutTests(result)
        ? { text: "ran no tests", tone: "text-muted-foreground", order: 3 }
        : { text: "passed", tone: "text-success", order: 5 };
    default:
      // A result of a newer version, in its own words and never as a pass.
      return {
        text: String(item.status).replaceAll("-", " "),
        tone: "text-amber-300",
        order: 1,
      };
  }
}

/** What became of the entries that were chosen; a file can hold many tests. */
function entryFacts(state: ChangeTestState): string {
  const counts = countChangeTests(state);
  return [
    `${counts.passed} passed`,
    counts.failed ? `${counts.failed} failed` : "",
    counts.preExisting ? `${counts.preExisting} already broken` : "",
    counts.skipped ? `${counts.skipped} not needed` : "",
    counts.unsettled ? `${counts.unsettled} without a result` : "",
    counts.accepted ? `${counts.accepted} accepted without a pass` : "",
    counts.addedByOrkestrator ? `${counts.addedByOrkestrator} added by Orkestrator` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * Asks for the reason before it accepts an entry without a pass. Keyed by the
 * entry's result, so a reason written for an older one starts over.
 */
function AcceptEntry({ item, onAccept }: { item: ChangeTestItem; onAccept: AcceptTest }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useId();
  if (!open) {
    return (
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="mt-1.5 h-7 px-2 text-xs"
        aria-label={`Accept without a pass: ${item.target}`}
        onClick={() => setOpen(true)}
      >
        Accept without a pass
      </Button>
    );
  }
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!reason.trim() || pending) return;
    setPending(true);
    setError(null);
    const failure = await onAccept(item.id, reason.trim(), changeTestResultKey(item));
    setPending(false);
    if (failure) setError(failure);
    else setOpen(false);
  };
  return (
    <form className="mt-1.5 flex flex-col gap-1.5" onSubmit={(event) => void submit(event)}>
      <label htmlFor={field} className="text-muted-foreground">
        Why may the change go on without it? The pull request shows this reason.
      </label>
      <Textarea
        id={field}
        autoFocus
        rows={2}
        maxLength={CHANGE_TEST_LIMITS.note}
        className="text-xs"
        value={reason}
        disabled={pending}
        onChange={(event) => setReason(event.target.value)}
      />
      {error ? (
        <p role="alert" className="break-words text-failure">
          {error}
        </p>
      ) : null}
      <div className="flex gap-1.5">
        <Button
          type="submit"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={pending || !reason.trim()}
        >
          Accept
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs"
          disabled={pending}
          onClick={() => setOpen(false)}
        >
          Cancel
        </Button>
      </div>
    </form>
  );
}

function TestEntry({
  item,
  status,
  result,
  coveredBy,
  onAccept,
}: {
  item: ChangeTestItem;
  status: EntryStatus;
  /** The command that gave a suite its result; several files can share one. */
  result: TestCommandResult | undefined;
  coveredBy: string | undefined;
  onAccept: AcceptTest | undefined;
}) {
  const ran = item.attempts && item.attempts > 1 ? `Ran ${item.attempts} times` : "";
  return (
    <li className="grid grid-cols-[6.5rem_minmax(0,1fr)_auto] gap-x-3 py-1.5">
      <span className={cn("font-medium", status.tone)}>{status.text}</span>
      <div className="min-w-0">
        <code className="break-all">{item.target}</code>
        {result && item.kind === "command" ? (
          <p className="tabular-nums">{testCommandCountText(result)}</p>
        ) : null}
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
        {item.accepted ? (
          <p className="break-words text-foreground">
            You accepted it on {new Date(item.accepted.acceptedAt).toLocaleString()} at{" "}
            <code>{item.accepted.headRef.slice(0, 9)}</code>: {item.accepted.reason}
          </p>
        ) : null}
        {onAccept ? (
          <AcceptEntry key={changeTestResultKey(item)} item={item} onAccept={onAccept} />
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
 * What the Test step of a build or Multi Review ran: how many tests passed,
 * failed and were skipped, what each entry did, then how the tests were chosen
 * and what nothing on the list covers. A projection of the backend's record;
 * nothing here decides what runs.
 */
export function PipelineTestStep({
  state,
  runs,
  onAccept,
}: {
  state: ChangeTestState;
  /** Every recorded run, which hold the counts; the list has none. */
  runs: readonly RecordedTestRun[];
  /** Set while the workflow is stopped here, so the user can accept an entry that blocks it. */
  onAccept?: AcceptTest;
}) {
  const [showAll, setShowAll] = useState(false);
  const results = useMemo(() => testResults(state, runs), [state, runs]);
  const commands = useMemo(() => testCommandResults(runs), [runs]);
  const targets = new Map(state.items.map((item) => [item.id, item.target]));
  const entries = state.items
    .map((item) => {
      const result = commands(item);
      return { item, result, status: entryStatus(item, result) };
    })
    .sort((a, b) => a.status.order - b.status.order);
  // The summary already gives the note that explains why no test ran.
  const reason = ranNoTests(results) ? noTestsReason(state) : undefined;
  const notes = state.notes.filter((note) => note !== reason);
  const visible = showAll ? entries : entries.slice(0, VISIBLE_ENTRIES);
  const repeated = state.runs.filter((run) => run.reason);
  return (
    <div
      data-testid="pipeline-test-list"
      className="mb-4 flex flex-col gap-3 text-xs leading-relaxed"
    >
      {hasTestResults(state) ? (
        <TestResultsSummary state={state} results={results} />
      ) : (
        <h3 className="text-sm font-semibold">{NO_TEST_RESULT_YET}</h3>
      )}
      {state.listProblem ? <p className="break-words text-failure">{state.listProblem}</p> : null}
      {visible.length > 0 ? (
        <section aria-label="Tests and checks">
          <h4 className="text-xs font-semibold">Tests and checks</h4>
          <ul className="mt-1 divide-y divide-divider">
            {visible.map(({ item, result, status }) => (
              <TestEntry
                key={item.id}
                item={item}
                status={status}
                result={result}
                coveredBy={item.coveredBy ? targets.get(item.coveredBy) : undefined}
                onAccept={canAcceptChangeTest(state, item) ? onAccept : undefined}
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
      {state.items.length > 0 || notes.length > 0 ? (
        <section aria-label="How the tests were chosen">
          <h4 className="text-xs font-semibold">How the tests were chosen</h4>
          <div className="mt-1 space-y-1 text-muted-foreground">
            {state.items.length > 0 ? (
              <p>
                Chosen: {changeTestSizeText(state)}. {entryFacts(state)}
              </p>
            ) : null}
            {notes.map((note) => (
              <p key={note} className="break-words">
                {note}
              </p>
            ))}
          </div>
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

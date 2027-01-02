import { useMemo, useState } from "react";
import {
  CHANGE_TEST_SOURCE_LABELS,
  changeTestPart,
  changeTestPartText,
  changeTestSizeText,
  countChangeTests,
  isPassedPart,
  isPreExistingChangeTestFailure,
  isSkippedTestFile,
  isUnrepairedCheck,
  silentTestRunner,
  type ChangeTestItem,
  type ChangeTestState,
} from "@orkestrator/protocol/change-tests";
import { REVIEW_VALIDATION_WORKER_SILENT_MS } from "@orkestrator/protocol/review-workflow";
import { TESTS_NEED_A_LOOK } from "@orkestrator/protocol/test-gaps";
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
import { clockText } from "@/components/review/queue-wait-text";
import { formatTestDuration } from "@/components/review/validation-test-tree";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { TestResultsSummary } from "./TestResultsSummary";
import { hasTestResults } from "./test-results-view";
import { UnrepairedChecks } from "./UnrepairedChecks";

/** Entries shown before the reader asks for the rest; a list can hold 1,500. */
const VISIBLE_ENTRIES = 40;

interface EntryStatus {
  text: string;
  tone: string;
  /** Entries that need the reader come first. */
  order: number;
}

function entryStatus(item: ChangeTestItem, result: TestCommandResult | undefined): EntryStatus {
  if (item.gap) return { text: "no pass", tone: "text-amber-300", order: -1 };
  if (isPreExistingChangeTestFailure(item)) {
    return { text: "already broken", tone: "text-amber-500", order: 2 };
  }
  // Not the word of a whole file's pass, and not its place in the list either.
  if (isPassedPart(item)) return { text: "part passed", tone: "text-success", order: 4 };
  // One command settles many files, whose own results say more than its count.
  const empty = item.kind === "command" && result !== undefined && ranWithoutTests(result) === true;
  switch (item.status) {
    case "failed":
      return { text: empty ? "ran no tests" : "failed", tone: "text-failure", order: 0 };
    case "unfinished":
      if (item.machineProblem) {
        return { text: "machine problem", tone: "text-failure", order: 1 };
      }
      return { text: "not finished", tone: "text-failure", order: 1 };
    case "pending":
      if (item.unstarted && (item.unstarted.cause ?? "not-started") !== "no-room") {
        return {
          text: item.unstarted.cause === "runner-lost" ? "runner lost" : "could not start",
          tone: "text-amber-300",
          order: 1,
        };
      }
      if (item.capacityWaitMs) {
        return { text: "waits for room", tone: "text-amber-300", order: 1 };
      }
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
    counts.parts ? `${counts.parts} passed in part` : "",
    counts.failed ? `${counts.failed} failed` : "",
    counts.preExisting ? `${counts.preExisting} already broken` : "",
    counts.skipped ? `${counts.skipped} not needed` : "",
    counts.unsettled ? `${counts.unsettled} without a result` : "",
    counts.gaps ? `${counts.gaps} without a pass` : "",
    counts.addedByOrkestrator ? `${counts.addedByOrkestrator} added by Orkestrator` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

/** Which part of its file an entry runs, or why all of it runs although a step named a part. */
function partNote(item: ChangeTestItem): string | undefined {
  // What it gave already says how much ran.
  if (!item.part || isPassedPart(item)) return undefined;
  if (item.part.whole) {
    const verb = item.status === "pending" ? "runs" : "ran";
    return `All of it ${verb}, not only a part: ${item.part.whole}`;
  }
  const { sections, tests } = changeTestPart(item)!;
  return `Only a part of it runs: ${changeTestPartText(item) ?? [...sections, ...tests].join(", ")}`;
}

function TestEntry({
  item,
  status,
  result,
  coveredBy,
}: {
  item: ChangeTestItem;
  status: EntryStatus;
  /** The command that gave a suite its result; several files can share one. */
  result: TestCommandResult | undefined;
  coveredBy: string | undefined;
}) {
  const ran = item.attempts && item.attempts > 1 ? `Ran ${item.attempts} times` : "";
  const part = partNote(item);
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
        {part ? <p className="break-words text-muted-foreground">{part}</p> : null}
        {item.rerunReason ? (
          <p className="break-words text-muted-foreground">
            {ran ? `${ran}: ` : "Runs again: "}
            {item.rerunReason}
          </p>
        ) : null}
        {coveredBy ? (
          <p className="break-words text-muted-foreground">Runs as part of {coveredBy}</p>
        ) : null}
        {/* The reason of a gap says what went wrong too. */}
        {item.gap || item.detail ? (
          <p
            className={cn(
              "break-words whitespace-pre-wrap",
              item.gap ||
                item.status === "failed" ||
                (item.status === "unfinished" && !isPassedPart(item)) ||
                isSkippedTestFile(item)
                ? "text-foreground"
                : "text-muted-foreground",
            )}
          >
            {/* Said in full above the list. */}
            {item.gap ??
              (isUnrepairedCheck(item) ? "Still fails because of this change." : item.detail)}
          </p>
        ) : null}
      </div>
      <span className="text-muted-foreground tabular-nums">
        {item.durationMs ? formatTestDuration(item.durationMs) : ""}
      </span>
    </li>
  );
}

/** The step ended without testing the change: no room on the machine, or its tests could not start. */
function NotCompleted({ stop }: { stop: NonNullable<ChangeTestState["capacityStop"]> }) {
  return (
    <section
      role="status"
      aria-label="Tests not completed"
      className="rounded-md border border-amber-300/40 p-2"
    >
      <h4 className="text-xs font-semibold text-amber-300">Not completed</h4>
      <p className="mt-1 break-words">{stop.reason}</p>
      <p className="mt-1 text-muted-foreground">
        Next try: {clockText(Date.parse(stop.retryAt), Date.parse(stop.at))}. No pull request is
        made ready or merged before these tests ran.
      </p>
    </section>
  );
}

/** The run's worker gives no sign of life. It is ended and replaced without anyone acting. */
function SilentRunner({ state }: { state: ChangeTestState }) {
  const since = silentTestRunner(state);
  const lost = state.runs.at(-1)?.lost;
  if (since === undefined || !lost) return null;
  const retryAt = Date.parse(lost.retryAt);
  // The date is left out while both lie on one day.
  const at = (time: number) => clockText(time, retryAt);
  return (
    <section
      role="status"
      aria-label="Test runner does not answer"
      className="rounded-md border border-amber-300/40 p-2"
    >
      <h4 className="text-xs font-semibold text-amber-300">The test runner does not answer</h4>
      <p className="mt-1 break-words">
        No sign of life since {at(Date.parse(since))}.{" "}
        {lost.tries === 0
          ? `After ${REVIEW_VALIDATION_WORKER_SILENT_MS / 60_000} minutes it counts as lost.`
          : `It could not be ended yet. Next try: ${at(retryAt)}.`}
      </p>
      <p className="mt-1 text-muted-foreground">
        It is then ended, and tests without a result run again by themselves.
      </p>
    </section>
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
}: {
  state: ChangeTestState;
  /** Every recorded run, which hold the counts; the list has none. */
  runs: readonly RecordedTestRun[];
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
  const gaps = visible.filter(({ item }) => item.gap);
  const others = visible.filter(({ item }) => !item.gap);
  const list = (shown: typeof visible) => (
    <ul className="mt-1 divide-y divide-divider">
      {shown.map(({ item, result, status }) => (
        <TestEntry
          key={item.id}
          item={item}
          status={status}
          result={result}
          coveredBy={item.coveredBy ? targets.get(item.coveredBy) : undefined}
        />
      ))}
    </ul>
  );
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
      {state.capacityStop ? (
        <NotCompleted stop={state.capacityStop} />
      ) : (
        <SilentRunner state={state} />
      )}
      {state.listProblem ? <p className="break-words text-failure">{state.listProblem}</p> : null}
      <UnrepairedChecks state={state} />
      {gaps.length > 0 || state.listGap ? (
        <section aria-label={TESTS_NEED_A_LOOK}>
          <h4 className="text-xs font-semibold text-amber-300">{TESTS_NEED_A_LOOK}</h4>
          {state.listGap ? <p className="mt-1 break-words">{state.listGap}</p> : null}
          {gaps.length > 0 ? list(gaps) : null}
        </section>
      ) : null}
      {others.length > 0 ? (
        <section aria-label="Tests and checks">
          <h4 className="text-xs font-semibold">Tests and checks</h4>
          {list(others)}
        </section>
      ) : null}
      {entries.length > VISIBLE_ENTRIES ? (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 self-start px-2 text-xs"
          aria-expanded={showAll}
          onClick={() => setShowAll(!showAll)}
        >
          {showAll ? "Show fewer" : `Show all ${entries.length}`}
        </Button>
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

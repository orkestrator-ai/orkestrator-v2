import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ChangeTestItem, ChangeTestStopCause } from "@orkestrator/protocol/change-tests";
import { boundPipelineAddressFindingsResult } from "@orkestrator/protocol/build-pipeline-address-findings-report";
import {
  collectRefusedEntries,
  KEPT_ENTRY_NOTE_PREFIX,
  keepDroppedEntries,
} from "@orkestrator/protocol/fix-report-entries";
import { testResults } from "@orkestrator/protocol/test-results";
import type { ReviewValidationTestSummary } from "@orkestrator/protocol/review-workflow";
import type { BuildPipeline } from "@/stores/buildPipelineStore";
import { clockText } from "@/components/review/queue-wait-text";
import { PipelineTestStep } from "./PipelineTestStep";
import { testNodeDetail } from "./test-results-view";
import { build, changeTests, session, testedRun, testsLastBuild } from "./pipeline-test-fixture";
import {
  cleanupBuildChatScope,
  graphNode,
  inspector,
  renderPipelineTab,
  restoreBuildChatTabMocks,
  selectedTitle,
  selectNode,
} from "./build-chat-tab-test-support";

afterAll(restoreBuildChatTabMocks);
afterEach(cleanupBuildChatScope);
afterEach(cleanup);

const counted = (passed: number, failed: number, skipped: number) => ({
  passed,
  failed,
  skipped,
  source: "output" as const,
});
/** A list whose tests have not run yet. */
const pendingTests = () => {
  const list = changeTests({ status: "listed", runs: [] });
  list.items = list.items.map(({ runId: _run, commandId: _command, durationMs: _ms, ...item }) => ({
    ...item,
    status: "pending",
  }));
  return list;
};
const text = () => screen.getByTestId("pipeline-test-list").textContent ?? "";

describe("PipelineTestStep", () => {
  test("leads with the tests that ran and keeps how they were chosen apart", () => {
    render(<PipelineTestStep state={changeTests()} runs={[testedRun()]} />);
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe(
      "27 tests passed, 0 failed, 1 skipped.",
    );
    expect(text()).toContain("1 check passed. 9 seconds.");
    const chosen = screen.getByRole("region", { name: "How the tests were chosen" });
    expect(chosen.textContent).toContain("Chosen: 2 of 5,208 test files and 1 check.");
    expect(chosen.textContent).toContain("3 passed · 1 added by Orkestrator");
    expect(text()).toContain("Orkestrator: Uses src/totals.ts");
    expect(text()).toContain("Ran 2 times: src/totals.ts changed after it passed.");
    expect(text()).toContain("1.8s");
    expect(screen.getByRole("region", { name: "Not covered" }).textContent).toContain(
      "Browser tests cannot be traced",
    );
  });

  test("says that a step without room did not complete, why, and when it tries again", () => {
    const state = pendingTests();
    state.items[0]!.capacityWaitMs = 12 * 60 * 60_000;
    const retryAt = "2026-12-26T10:10:00.000Z";
    state.capacityStop = {
      reason: "The machine had no room for 3 tests within 12 hours, so the change is not tested.",
      at: "2026-12-26T10:00:00.000Z",
      retryAt,
    };
    const view = render(<PipelineTestStep state={state} runs={[]} />);
    const notice = screen.getByRole("status", { name: "Tests not completed" });
    expect(notice.textContent).toContain("the change is not tested");
    expect(notice.textContent).toContain(
      `Next try: ${clockText(Date.parse(retryAt), Date.parse(retryAt))}. No pull request is made ready`,
    );
    const waiting = screen
      .getAllByRole("listitem")
      .filter((row) => row.textContent!.startsWith("waits for room"));
    expect(waiting).toHaveLength(1);
    // Nothing of it is left once the step goes on.
    delete state.capacityStop;
    view.rerender(<PipelineTestStep state={{ ...state }} runs={[]} />);
    expect(screen.queryByRole("status", { name: "Tests not completed" }) === null).toBe(true);
  });

  const stoppedBy = (cause?: ChangeTestStopCause) => {
    const state = pendingTests();
    const at = "2026-12-26T10:00:00.000Z";
    state.capacityStop = { reason: "It did not run.", at, retryAt: at, ...(cause && { cause }) };
    return state;
  };

  test.each([
    [undefined, "Not completed: no room"],
    ["no-room", "Not completed: no room"],
    ["runner-lost", "Not completed: runner lost"],
    ["queue-broken", "Not completed: test queue stuck"],
    ["not-started", "Not completed: could not start"],
  ] as const)("the node's line names what stopped the step: %s", (cause, line) => {
    const state = stoppedBy(cause);
    expect(testNodeDetail(state, testResults(state, []))).toBe(line);
  });

  test.each([
    ["runner-lost", "runner lost"],
    ["queue-broken", "could not start"],
    ["no-room", "waits for room"],
  ] as const)(
    "a test that never started says so instead of waiting for room: %s",
    (cause, word) => {
      const state = stoppedBy(cause);
      state.items[0]!.capacityWaitMs = 60_000;
      state.items[0]!.unstarted = { runs: 5, reason: "It did not start.", cause };
      render(<PipelineTestStep state={state} runs={[]} />);
      const rows = screen.getAllByRole("listitem").map((row) => row.textContent!);
      expect(rows.filter((row) => row.startsWith(word))).toHaveLength(1);
    },
  );

  test("says that the runner does not answer, since when, and what happens next", () => {
    const since = "2026-12-26T10:00:00.000Z";
    const retryAt = "2026-12-26T10:02:00.000Z";
    const state = pendingTests();
    const run = { runId: "run-1", headRef: "a".repeat(40), startedAt: since, items: 3 };
    state.runs = [{ ...run, lost: { tries: 0, retryAt, since } }];
    const view = render(<PipelineTestStep state={state} runs={[]} />);
    const notice = () => screen.queryByRole("status", { name: "Test runner does not answer" });
    const clock = (at: string) => clockText(Date.parse(at), Date.parse(retryAt));
    expect(notice()!.textContent).toContain(`No sign of life since ${clock(since)}.`);
    expect(notice()!.textContent).toContain("After 2 minutes it counts as lost.");
    expect(testNodeDetail(state, testResults(state, []))).toBe("Not completed: runner hangs");
    // Ending it did not work yet.
    state.runs = [{ ...run, lost: { tries: 1, retryAt, since } }];
    view.rerender(<PipelineTestStep state={{ ...state }} runs={[]} />);
    expect(notice()!.textContent).toContain(`Next try: ${clock(retryAt)}.`);
    state.runs = [run];
    view.rerender(<PipelineTestStep state={{ ...state }} runs={[]} />);
    expect(notice() === null).toBe(true);
  });

  test("puts failed and unfinished tests first and separates already broken ones", () => {
    const state = changeTests();
    state.items[2] = { ...state.items[2]!, status: "failed", detail: "2 type errors" };
    state.items.push(
      { ...state.items[0]!, id: "t4", target: "tests/old.test.ts", status: "failed" },
      { ...state.items[0]!, id: "t5", target: "tests/slow.test.ts", status: "unfinished" },
    );
    state.items[3]!.verdict = "unrelated";
    render(<PipelineTestStep state={state} runs={[]} />);
    const rows = screen
      .getAllByRole("listitem")
      .map((row) => row.textContent ?? "")
      .filter((row) => /^(failed|not finished|already broken|passed)/.test(row));
    expect(
      rows.map((row) => row.match(/^(failed|not finished|already broken|passed)/)![0]),
    ).toEqual(["failed", "not finished", "already broken", "passed", "passed"]);
    expect(rows[0]).toContain("2 type errors");
  });

  test("a part that passed says how much ran and is no passed file", () => {
    const state = changeTests();
    const part = { tests: [], sections: ["rounding"], size: { tests: 12, total: 750 } };
    state.items[0] = {
      ...state.items[0]!,
      status: "unfinished",
      detail: "Only a part of it ran, and that passed: 12 of 750 tests in totals.",
      part: {
        ...part,
        passed: { runId: "validation-1", commandId: "test-02", passed: 12, skipped: 0 },
      },
    };
    const view = render(<PipelineTestStep state={state} runs={[]} />);
    const row = (target: string) =>
      screen.getAllByRole("listitem").find((entry) => entry.textContent!.includes(target))!
        .textContent!;
    expect(row("totals.test.ts")).toStartWith("part passed");
    expect(row("totals.test.ts")).toContain("12 of 750 tests in totals");
    expect(text()).toContain("2 passed · 1 passed in part");
    expect(text()).not.toContain("not finished");

    // Before it ran, and once all of it has to run.
    state.items[0] = { ...state.items[0]!, status: "pending", part };
    view.rerender(<PipelineTestStep state={{ ...state }} runs={[]} />);
    expect(row("totals.test.ts")).toContain("Only a part of it runs: 12 of 750 tests in totals");
    // Without its size yet it names its tests, and not hundreds of them.
    const tests = Array.from({ length: 199 }, (_, index) => `adds ${index + 1}`);
    state.items[0] = { ...state.items[0]!, part: { tests, sections: ["rounding"] } };
    view.rerender(<PipelineTestStep state={{ ...state }} runs={[]} />);
    expect(row("totals.test.ts")).toContain("Only a part of it runs: rounding, adds 1, adds 2,");
    expect(row("totals.test.ts")).toContain("adds 19 and 180 more");
    expect(row("totals.test.ts")).not.toContain("adds 20");
    state.items[0] = { ...state.items[0]!, part: { ...part, whole: "The change edits it." } };
    view.rerender(<PipelineTestStep state={{ ...state }} runs={[]} />);
    expect(row("totals.test.ts")).toContain(
      "All of it runs, not only a part: The change edits it.",
    );
  });

  test("a file that skipped itself counts as open; a suite that is not needed does not", () => {
    const state = changeTests();
    state.items[1] = { ...state.items[1]!, status: "skipped" };
    state.items[2] = { ...state.items[2]!, kind: "command", target: "e2e", status: "skipped" };
    render(<PipelineTestStep state={state} runs={[]} />);
    expect(text()).toContain("1 passed · 1 not needed · 1 without a result");
    const rows = screen
      .getAllByRole("listitem")
      .flatMap((row) => row.textContent?.match(/^(skipped itself|not needed|passed)/)?.[0] ?? []);
    expect(rows).toEqual(["skipped itself", "not needed", "passed"]);
  });

  const suite = (patch: Partial<ChangeTestItem> = {}): ChangeTestItem => ({
    id: "t1",
    kind: "command",
    target: "cargo test --workspace",
    addedBy: "build",
    reason: "The change is in Rust",
    status: "passed",
    runId: "validation-1",
    commandId: "test-02",
    ...patch,
  });
  const suiteRun = (testSummary?: ReviewValidationTestSummary) => {
    const run = testedRun();
    run.results = [{ ...run.results[1]!, command: "cargo test --workspace", testSummary }];
    return run;
  };
  const summary = () => screen.getByTestId("test-results-summary");

  test("a suite is one command with its own count, not a test file", () => {
    render(
      <PipelineTestStep
        state={changeTests({ items: [suite()] })}
        runs={[suiteRun(counted(46, 0, 1))]}
      />,
    );
    expect(summary().textContent).toStartWith("46 tests passed, 0 failed, 1 skipped.");
    expect(summary().textContent).toContain("1 suite passed.");
    const list = screen.getByRole("region", { name: "Tests and checks" }).textContent;
    expect(list).toContain("cargo test --workspace");
    expect(list).toContain("46 tests passed, 0 failed, 1 skipped");
    expect(text()).not.toContain("test-02");
  });

  test("an output without a count reads unknown, never zero", () => {
    render(<PipelineTestStep state={changeTests({ items: [suite()] })} runs={[suiteRun()]} />);
    expect(summary().textContent).toContain("The number of tests is unknown");
    expect(text()).toContain("Number of tests unknown");
    expect(text()).not.toContain("0 failed");
  });

  test("a command that ran no tests is not shown as a pass", () => {
    render(
      <PipelineTestStep
        state={changeTests({ items: [suite()], notes: [] })}
        runs={[suiteRun(counted(0, 0, 0))]}
      />,
    );
    expect(summary().dataset.tone).toBe("none");
    expect(summary().textContent).toStartWith("No tests ran.");
    expect(screen.getByText("ran no tests", { exact: true })).toBeTruthy();
  });

  test("one the step stopped on is red, and still says that it ran no tests", () => {
    const item = suite({ status: "failed", verdict: "undetermined", detail: "Ran no tests." });
    render(
      <PipelineTestStep
        state={changeTests({ rules: "required", items: [item], notes: [] })}
        runs={[suiteRun(counted(0, 0, 0))]}
      />,
    );
    expect(summary().dataset.tone).toBe("failed");
    expect(screen.getByText("ran no tests", { exact: true }).className).toContain("text-failure");
  });

  test("lists each check without a pass first and apart, with its reason", () => {
    const missing = "The program docker is not installed on this machine.";
    render(
      <PipelineTestStep
        state={changeTests({
          rules: "required",
          status: "finished",
          listGap: "The list of tests could not be checked.",
          items: [
            suite(),
            suite({
              id: "t2",
              target: "make test",
              ticket: true,
              status: "unfinished",
              detail: "docker: command not found",
              gap: missing,
            }),
          ],
        })}
        runs={[suiteRun(counted(46, 0, 0))]}
      />,
    );
    const gaps = screen.getByRole("region", { name: "Tests need a look" });
    expect(gaps.textContent).toContain("The list of tests could not be checked.");
    expect(gaps.textContent).toContain("no pass");
    expect(gaps.textContent).toContain("make test");
    expect(gaps.textContent).toContain(missing);
    // The reason stands for the raw result.
    expect(gaps.textContent).not.toContain("command not found");
    expect(gaps.textContent).not.toContain("cargo test");
    const rest = screen.getByRole("region", { name: "Tests and checks" });
    expect(rest.textContent).toContain("cargo test --workspace");
    expect(rest.textContent).not.toContain("make test");
    expect(summary().dataset.tone).toBe("open");
    expect(summary().textContent).toContain("2 without a pass need a look.");
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  test("a check the machine stopped is a machine problem, not a failure", () => {
    const item = suite({
      status: "unfinished",
      machineProblem: "The machine ran out of memory.",
      runId: undefined,
    });
    render(
      <PipelineTestStep state={changeTests({ rules: "required", items: [item] })} runs={[]} />,
    );
    expect(screen.getByText("machine problem", { exact: true })).toBeTruthy();
  });

  test("a build without gaps has no section for them", () => {
    render(<PipelineTestStep state={changeTests({ rules: "required" })} runs={[testedRun()]} />);
    expect(screen.queryByRole("region", { name: "Tests need a look" }) === null).toBe(true);
  });

  test("a change that needs no test says why, in grey", () => {
    render(
      <PipelineTestStep
        state={changeTests({ items: [], notes: ["Only documentation changed."] })}
        runs={[]}
      />,
    );
    expect(summary().dataset.tone).toBe("none");
    expect(summary().textContent).toBe("No tests ran.Why: Only documentation changed.");
  });

  test("a result this version does not know keeps its own words", () => {
    const item = suite({ status: "accepted-by-user" as ChangeTestItem["status"] });
    render(<PipelineTestStep state={changeTests({ items: [item] })} runs={[suiteRun()]} />);
    expect(screen.getByText("accepted by user", { exact: true })).toBeTruthy();
    expect(summary().dataset.tone).toBe("open");
  });

  test("says so while nothing has a result", () => {
    const items = [suite({ status: "pending", runId: undefined, commandId: undefined })];
    render(<PipelineTestStep state={changeTests({ status: "running", items })} runs={[]} />);
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("No test has a result yet");
  });

  test("a check that passed first does not say that no tests ran", () => {
    const list = pendingTests();
    list.status = "running";
    list.items = list.items.map((entry) =>
      entry.kind === "check" ? { ...entry, status: "passed" } : entry,
    );
    render(<PipelineTestStep state={list} runs={[]} />);
    expect(summary().textContent).toStartWith("No test has a result yet.");
    expect(text()).not.toContain("No tests ran");
    expect(text()).not.toContain("Why:");
  });

  test("keeps a long list short until the reader asks for it", () => {
    const items = Array.from({ length: 90 }, (_, index): ChangeTestItem => ({
      id: `t${index}`,
      kind: "file",
      target: `tests/${index}.test.ts`,
      addedBy: "orkestrator",
      reason: "Uses the change",
      status: "passed",
    }));
    render(<PipelineTestStep state={changeTests({ items })} runs={[]} />);
    expect(text()).not.toContain("tests/80.test.ts");
    fireEvent.click(screen.getByRole("button", { name: "Show all 90" }));
    expect(text()).toContain("tests/80.test.ts");
  });
});

describe("the Test step in the pipeline tab", () => {
  test("names the phase, opens the list, and takes no message", () => {
    renderPipelineTab(
      testsLastBuild({
        phase: "preparing-package",
        sessions: [session("build", "b", 1), session("review", "r", 60)],
        currentSessionIndex: 1,
        changeTests: pendingTests(),
      }),
    );
    expect(screen.getByTestId("build-pipeline-header").textContent).toContain("Testing");
    expect(screen.getByRole("button", { name: "Restart test stage" })).toBeTruthy();
    expect(graphNode("Test").textContent).toContain("2 of 5,208 test files");
    expect(inspector().textContent).toContain("Orkestrator is checking the list of tests");
    expect(inspector().textContent).toContain("tests/unit/invoice.test.ts");
    expect(screen.queryByRole("textbox") === null).toBe(true);
  });

  const verified = (patch: Partial<BuildPipeline>) =>
    testsLastBuild({
      phase: "complete",
      sessions: [
        session("build", "b", 1),
        session("review", "r", 60),
        session("verify", "v", 400),
        session("pr", "p", 460),
      ],
      currentSessionIndex: 3,
      ...patch,
    });

  test("a finished build opens on Notes, led by the results, which lead to the Test step", () => {
    renderPipelineTab(verified({ validationRun: testedRun(), changeTests: changeTests() }));
    expect(selectedTitle()).toBe("Notes");
    const notes = screen.getByTestId("pipeline-notes");
    expect(within(notes).getByRole("heading", { level: 2 }).textContent).toBe(
      "27 tests passed, 0 failed, 1 skipped.",
    );
    fireEvent.click(within(notes).getByRole("button", { name: "Open the Test step" }));
    expect(selectedTitle()).toBe("Test");
    expect(graphNode("Test").textContent).toContain("27 tests passed, 0 failed, 1 skipped");
    expect(graphNode("Test").textContent).toContain("typecheck");
    expect(graphNode("Test").textContent).not.toContain("test-01");
  });

  test("a finished build with gaps names them in Notes, without asking for anything", () => {
    const state = changeTests({ rules: "required" });
    const skipped = "The file skipped every test in it.";
    state.items = [
      ...state.items,
      ...Array.from({ length: 5 }, (_, index): ChangeTestItem => ({
        ...state.items[0]!,
        id: `gap-${index}`,
        target: `tests/live/${index}.test.ts`,
        status: "skipped",
        gap: skipped,
      })),
    ];
    renderPipelineTab(verified({ validationRun: testedRun(), changeTests: state }));
    expect(selectedTitle()).toBe("Notes");
    const notes = screen.getByTestId("pipeline-notes");
    const gaps = within(notes).getByRole("region", { name: "Tests need a look" });
    expect(gaps.textContent).toContain("tests/live/2.test.ts");
    expect(gaps.textContent).toContain("and 2 more with the same reason");
    expect(gaps.textContent?.split(skipped)).toHaveLength(2);
    expect(notes.textContent).not.toContain("Nothing was flagged");
    expect(graphNode("Notes").textContent).toContain("Tests need a look");
    const node = graphNode("Test");
    expect(node.getAttribute("aria-label")).toContain("Tests need a look");
    expect(node.textContent).toContain("5 without a pass");
  });

  test("a check the change still breaks leads Notes and the Test step with its error", () => {
    const state = changeTests({ rules: "required" });
    const detail = "Exit code 1. The error: src/totals.ts:12: unused variable";
    const broken: ChangeTestItem = {
      ...state.items[2]!,
      id: "t4",
      target: "bun run lint",
      status: "failed",
      verdict: "related",
      unrepaired: true,
      detail,
    };
    state.items = [...state.items, broken];
    renderPipelineTab(verified({ validationRun: testedRun(), changeTests: state }));
    const notes = screen.getByTestId("pipeline-notes");
    const section = within(notes).getByRole("region", { name: "Not ready to merge" });
    expect(section.textContent).toContain("bun run lint");
    expect(section.textContent).toContain("Still fails because of this change.");
    expect(section.textContent).toContain(detail);
    expect(notes.textContent).not.toContain("Nothing was flagged");
    expect(graphNode("Notes").textContent).toContain("Not ready to merge");
    selectNode("Test");
    // The list points to it without repeating the error.
    expect(text().split(detail)).toHaveLength(2);
    expect(screen.getByRole("region", { name: "Not ready to merge" })).toBeTruthy();
  });

  test("a step that ran no test is grey and gives the reason", () => {
    renderPipelineTab(
      verified({
        changeTests: changeTests({ items: [], runs: [], notes: ["Only documentation changed."] }),
      }),
    );
    const node = graphNode("Test");
    expect(node.getAttribute("aria-label")).toContain("No tests ran");
    expect(node.hasAttribute("data-flow-neutral")).toBe(true);
    expect(node.className).not.toContain("success");
    selectNode("Test");
    expect(inspector().textContent).toContain("Why: Only documentation changed.");
    expect(inspector().textContent).not.toContain("Every result still applied");
  });

  test("results that still applied are a pass", () => {
    renderPipelineTab(
      verified({
        sessions: [
          session("build", "b", 1),
          session("review", "r", 60),
          session("verify", "v1", 400),
          session("rework", "f", 460, { iteration: 1 }),
          session("verify", "v2", 520, { iteration: 1 }),
        ],
        currentSessionIndex: 4,
        validationRun: testedRun(),
        changeTests: changeTests(),
      }),
    );
    expect(graphNode("Test 2").hasAttribute("data-flow-neutral")).toBe(false);
    selectNode("Test 2");
    expect(inspector().textContent).toContain("nothing had to run again");
    expect(inspector().textContent).toContain("27 tests passed");
  });

  test("an earlier run keeps its own counts", () => {
    renderPipelineTab(
      verified({
        sessions: [
          session("build", "b", 1),
          session("review", "r", 60),
          session("verify", "v1", 120),
          session("rework", "f", 150, { iteration: 1 }),
          session("verify", "v2", 520, { iteration: 1 }),
        ],
        currentSessionIndex: 4,
        validationHistory: [
          {
            runId: "earlier",
            iteration: 0,
            status: "completed",
            headRef: "b".repeat(40),
            startedAt: "2026-07-29T00:01:55.000Z",
            commands: [
              {
                id: "test-01",
                command: "cargo test",
                status: "failed",
                exitCode: 101,
                durationMs: 4_000,
                testSummary: counted(20, 2, 0),
              },
            ],
          },
        ],
        validationRun: testedRun(),
        changeTests: changeTests(),
      }),
    );
    expect(graphNode("Test").textContent).toContain("20 tests passed, 2 failed, 0 skipped");
    selectNode("Test");
    expect(screen.getByTestId("pipeline-earlier-test-run").textContent).toBe(
      "20 tests passed, 2 failed, 0 skipped",
    );
  });

  test("a build that stopped on its tests opens on the Test step", () => {
    const failing = changeTests();
    failing.items[1]!.status = "failed";
    renderPipelineTab(
      testsLastBuild({
        phase: "paused",
        pausedFromPhase: "preparing-package",
        sessions: [
          session("build", "b", 1),
          session("review", "r", 60),
          session("address-findings", "a", 100),
        ],
        currentSessionIndex: 2,
        validationRun: testedRun(),
        changeTests: failing,
      }),
    );
    expect(selectedTitle()).toBe("Test");
    expect(screen.getByTestId("test-results-summary").dataset.tone).toBe("failed");
  });

  test("a build of the other order shows no recorded tests in Notes", () => {
    renderPipelineTab(build({ phase: "complete", sessions: [session("build", "b", 1)] }));
    expect(screen.queryByTestId("pipeline-recorded-tests") === null).toBe(true);
  });

  test("shows what a Build session handed over", () => {
    renderPipelineTab(
      testsLastBuild({
        phase: "reviewing",
        sessions: [
          session("build", "b", 1, {
            implementationReport: {
              complete: true,
              summary: "Added the rounding rule.",
              filesChanged: ["src/totals.ts"],
              commandsRun: [],
              notes: [
                `${KEPT_ENTRY_NOTE_PREFIX}failed check \`bun run lint\` (2 errors.)`,
                "Kept the old export.",
              ],
              limitations: [],
            },
          }),
          session("review", "r", 60, { status: "running", completedAt: undefined }),
        ],
        currentSessionIndex: 1,
      }),
    );
    selectNode("Build");
    const report = screen.getByTestId("pipeline-address-report");
    expect(report.textContent).toContain("Build report");
    // An entry left out after a refusal shows in the closed line and has its own section.
    expect(report.querySelector("summary")!.textContent).toContain("1 left out");
    const kept = within(report).getByTestId("kept-report-entries");
    expect(kept.textContent).toContain("failed check `bun run lint` (2 errors.)");
    expect(kept.textContent).not.toContain(KEPT_ENTRY_NOTE_PREFIX.trim());
    expect(kept.textContent).not.toContain("Kept the old export.");
    expect(report.querySelector('[aria-label="Notes"]')!.textContent).toBe(
      "NotesKept the old export.",
    );
  });

  test.each([
    [7, 7],
    [12, 12],
    [30, 25],
  ])("counts %i entries a report left out, in %i lines", (left, lines) => {
    const report = {
      complete: true,
      summary: "Added the rounding rule.",
      filesChanged: [],
      commandsRun: [],
      notes: ["Kept the old export."],
      limitations: [] as string[],
    };
    const limitations = Array.from({ length: left }, (_, index) => `Case ${index} is not tested.`);
    // Through the backend's own steps: many entries share a note.
    const implementationReport = boundPipelineAddressFindingsResult(
      keepDroppedEntries(report, collectRefusedEntries([], { ...report, limitations })),
    );
    renderPipelineTab(
      testsLastBuild({
        phase: "reviewing",
        sessions: [
          session("build", "b", 1, { implementationReport }),
          session("review", "r", 60, { status: "running", completedAt: undefined }),
        ],
        currentSessionIndex: 1,
      }),
    );
    selectNode("Build");
    const shown = screen.getByTestId("pipeline-address-report");
    expect(shown.querySelector("summary")!.textContent).toContain(`${left} left out`);
    const items = within(shown).getByTestId("kept-report-entries").querySelectorAll("li");
    expect(items).toHaveLength(lines);
    expect(items[0]!.textContent).toBe("limitation: Case 0 is not tested.");
    expect(items[lines - 1]!.textContent).toBe(
      left === lines
        ? `limitation: Case ${left - 1} is not tested.`
        : `${left - lines + 1} more failed checks or limitations`,
    );
  });
});

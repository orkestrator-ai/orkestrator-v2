import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { changeTestResultKey, type ChangeTestItem } from "@orkestrator/protocol/change-tests";
import type { ReviewValidationTestSummary } from "@orkestrator/protocol/review-workflow";
import type { BuildPipeline } from "@/stores/buildPipelineStore";
import { PipelineTestStep, type AcceptTest } from "./PipelineTestStep";
import { build, changeTests, session, testedRun, testsLastBuild } from "./pipeline-test-fixture";
import {
  acceptTestMock,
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

  test("names what waits for the user, what the machine stopped and what was accepted", () => {
    const open = { status: "unfinished", runId: undefined, commandId: undefined } as const;
    const accepted = {
      reason: "Known.",
      acceptedAt: "2026-12-25T10:00:00.000Z",
      headRef: "a".repeat(40),
    };
    render(
      <PipelineTestStep
        state={changeTests({
          rules: "required",
          items: [
            suite({ ...open, target: "npm run e2e", ticket: true }),
            suite({ id: "t2", target: "make test", status: "unfinished", machineProblem: true }),
            suite({ id: "t3", target: "npm test", status: "failed", accepted }),
          ],
        })}
        runs={[]}
      />,
    );
    for (const word of ["waits for you", "machine problem", "accepted"])
      expect(screen.getByText(word, { exact: true })).toBeTruthy();
    expect(summary().dataset.tone).toBe("open");
    expect(summary().textContent).toContain("waiting for the user");
    expect(summary().textContent).toContain("1 did not pass and was accepted by the user.");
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

describe("accepting a check", () => {
  const failing = () => {
    const state = changeTests({ status: "finished", rules: "required" });
    state.items[0] = { ...state.items[0]!, status: "failed", verdict: "undetermined" };
    return state;
  };
  const target = "Accept without a pass: tests/unit/totals.test.ts";

  test("only an entry that blocks can be accepted, and only with a reason", async () => {
    const onAccept = mock<AcceptTest>(async () => null);
    render(<PipelineTestStep state={failing()} runs={[]} onAccept={onAccept} />);
    const buttons = screen.getAllByRole("button", { name: /^Accept without a pass/ });
    expect(buttons.map((button) => button.getAttribute("aria-label"))).toEqual([target]);
    fireEvent.click(buttons[0]!);
    const accept = () => screen.getByRole<HTMLButtonElement>("button", { name: "Accept" });
    expect(accept().disabled).toBe(true);
    fireEvent.change(screen.getByRole("textbox", { name: /Why may the change go on/ }), {
      target: { value: "  The site is down.  " },
    });
    fireEvent.click(accept());
    await waitFor(() => expect(onAccept).toHaveBeenCalledTimes(1));
    expect(onAccept).toHaveBeenCalledWith(
      failing().items[0]!.id,
      "The site is down.",
      changeTestResultKey(failing().items[0]!),
    );
    await waitFor(() => expect(screen.queryByRole("textbox") === null).toBe(true));
  });

  test("a newer result drops the reason written for the old one", () => {
    const { rerender } = render(
      <PipelineTestStep state={failing()} runs={[]} onAccept={async () => null} />,
    );
    fireEvent.click(screen.getByRole("button", { name: target }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Known." } });
    // The same result again, as any other update of the build brings it.
    rerender(<PipelineTestStep state={failing()} runs={[]} onAccept={async () => null} />);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Known.");
    const newer = failing();
    newer.items[0] = { ...newer.items[0]!, runId: "validation-2", detail: "Failed: subtracts" };
    rerender(<PipelineTestStep state={newer} runs={[]} onAccept={async () => null} />);
    expect(screen.queryByRole("textbox") === null).toBe(true);
    expect(screen.getByRole("button", { name: target })).toBeTruthy();
  });

  test("a refusal keeps the reason and is shown", async () => {
    render(
      <PipelineTestStep state={failing()} runs={[]} onAccept={async () => "The build moved on"} />,
    );
    fireEvent.click(screen.getByRole("button", { name: target }));
    const field = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(field, { target: { value: "Known." } });
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("The build moved on"),
    );
    expect(field.value).toBe("Known.");
  });

  test("offers nothing while the build runs, or for a record from before the rules", () => {
    const offered = () => screen.queryAllByRole("button", { name: /^Accept without a pass/ });
    render(<PipelineTestStep state={failing()} runs={[]} />);
    expect(offered()).toHaveLength(0);
    cleanup();
    const { rules: _rules, ...before } = failing();
    render(<PipelineTestStep state={before} runs={[]} onAccept={async () => null} />);
    expect(offered()).toHaveLength(0);
  });

  test("shows who accepted it, why and for which commit", () => {
    const state = failing();
    state.items[0]!.accepted = {
      reason: "The site is down.",
      acceptedAt: "2026-12-25T10:00:00.000Z",
      headRef: "abcdef0123456789abcdef0123456789abcdef01",
    };
    render(<PipelineTestStep state={state} runs={[]} onAccept={async () => null} />);
    expect(text()).toContain("1 accepted without a pass");
    expect(text()).toContain("You accepted it on");
    expect(text()).toContain("abcdef012: The site is down.");
    expect(screen.queryAllByRole("button", { name: /^Accept without a pass/ })).toHaveLength(0);
  });
});

describe("the Test step in the pipeline tab", () => {
  test("a build stopped at Test sends the acceptance to the backend", async () => {
    const state = changeTests({ status: "finished", rules: "required" });
    state.items[0] = { ...state.items[0]!, status: "failed", verdict: "undetermined" };
    const stopped = testsLastBuild({
      phase: "paused",
      pausedFromPhase: "preparing-package",
      sessions: [session("build", "b", 1), session("review", "r", 60)],
      currentSessionIndex: 1,
      changeTests: state,
    });
    acceptTestMock.mockImplementation(async () => stopped);
    renderPipelineTab(stopped);
    selectNode("Test");
    fireEvent.click(
      screen.getByRole("button", { name: `Accept without a pass: ${state.items[0].target}` }),
    );
    fireEvent.change(screen.getByRole("textbox", { name: /Why may the change go on/ }), {
      target: { value: "Known here." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Accept" }));
    await waitFor(() =>
      expect(acceptTestMock).toHaveBeenCalledWith(
        stopped.id,
        state.items[0]!.id,
        "Known here.",
        changeTestResultKey(state.items[0]!),
      ),
    );
  });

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
              notes: [],
              limitations: [],
            },
          }),
          session("review", "r", 60, { status: "running", completedAt: undefined }),
        ],
        currentSessionIndex: 1,
      }),
    );
    selectNode("Build");
    expect(screen.getByTestId("pipeline-address-report").textContent).toContain("Build report");
  });
});

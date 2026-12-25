import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { changeTestResultKey, type ChangeTestItem } from "@orkestrator/protocol/change-tests";
import { PipelineTestStep, type AcceptTest } from "./PipelineTestStep";
import { changeTests, session, testsLastBuild } from "./pipeline-test-fixture";
import {
  acceptTestMock,
  cleanupBuildChatScope,
  graphNode,
  inspector,
  renderPipelineTab,
  restoreBuildChatTabMocks,
  selectNode,
} from "./build-chat-tab-test-support";

afterAll(restoreBuildChatTabMocks);
afterEach(cleanupBuildChatScope);
afterEach(cleanup);

const text = () => screen.getByTestId("pipeline-test-list").textContent ?? "";

describe("PipelineTestStep", () => {
  test("says how long the list is, why, who added each test and what is not covered", () => {
    render(<PipelineTestStep state={changeTests()} />);
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe(
      "2 of 5,208 test files and 1 check",
    );
    expect(text()).toContain("3 passed · 1 added by Orkestrator");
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
    render(<PipelineTestStep state={state} />);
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
    render(<PipelineTestStep state={state} />);
    expect(text()).toContain("1 passed · 1 not needed · 1 without a result");
    const rows = screen
      .getAllByRole("listitem")
      .flatMap((row) => row.textContent?.match(/^(skipped itself|not needed|passed)/)?.[0] ?? []);
    expect(rows).toEqual(["skipped itself", "not needed", "passed"]);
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
    render(<PipelineTestStep state={changeTests({ items })} />);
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
    render(<PipelineTestStep state={failing()} onAccept={onAccept} />);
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
    const { rerender } = render(<PipelineTestStep state={failing()} onAccept={async () => null} />);
    fireEvent.click(screen.getByRole("button", { name: target }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Known." } });
    // The same result again, as any other update of the build brings it.
    rerender(<PipelineTestStep state={failing()} onAccept={async () => null} />);
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").value).toBe("Known.");
    const newer = failing();
    newer.items[0] = { ...newer.items[0]!, runId: "validation-2", detail: "Failed: subtracts" };
    rerender(<PipelineTestStep state={newer} onAccept={async () => null} />);
    expect(screen.queryByRole("textbox") === null).toBe(true);
    expect(screen.getByRole("button", { name: target })).toBeTruthy();
  });

  test("a refusal keeps the reason and is shown", async () => {
    render(<PipelineTestStep state={failing()} onAccept={async () => "The build moved on"} />);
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
    render(<PipelineTestStep state={failing()} />);
    expect(offered()).toHaveLength(0);
    cleanup();
    const { rules: _rules, ...before } = failing();
    render(<PipelineTestStep state={before} onAccept={async () => null} />);
    expect(offered()).toHaveLength(0);
  });

  test("shows who accepted it, why and for which commit", () => {
    const state = failing();
    state.items[0]!.accepted = {
      reason: "The site is down.",
      acceptedAt: "2026-12-25T10:00:00.000Z",
      headRef: "abcdef0123456789abcdef0123456789abcdef01",
    };
    render(<PipelineTestStep state={state} onAccept={async () => null} />);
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
        changeTests: changeTests({ status: "listed", runs: [] }),
      }),
    );
    expect(screen.getByTestId("build-pipeline-header").textContent).toContain("Testing");
    expect(screen.getByRole("button", { name: "Restart test stage" })).toBeTruthy();
    expect(graphNode("Test").textContent).toContain("2 of 5,208 test files");
    expect(inspector().textContent).toContain("Orkestrator is checking the list of tests");
    expect(inspector().textContent).toContain("tests/unit/invoice.test.ts");
    expect(screen.queryByRole("textbox") === null).toBe(true);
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

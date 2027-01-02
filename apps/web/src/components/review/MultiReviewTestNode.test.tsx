/**
 * The Test step of a Multi Review that tests after its fixes, in the review
 * tab: where it stands in the flow, what the reader sees of its tests, and
 * which actions start, pause or stop it.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import {
  collectRefusedEntries,
  keepDroppedEntries,
} from "@orkestrator/protocol/fix-report-entries";
import type { MultiReviewTesting, MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import { renderInAppCommandScope } from "@/test/render-in-node-scope";
import { appCommandStore } from "@/test/app-command-store";
import { multiReviewStore } from "@/stores/multiReviewStore";
import { changeTests, testedRun } from "@/components/build-pipeline/pipeline-test-fixture";
import {
  TEST_CLEAN_STRUCTURED_REVIEW_REPORT,
  TEST_STRUCTURED_REVIEW_REPORT,
} from "@/components/build-pipeline/structured-review-test-fixture";
import { expectDomAbsent } from "../../../../../tests/bounded-test-diagnostics";
import {
  addressFindingsStep,
  autoPrLaunchNotice,
  multiReviewTestStep,
  pullRequestStep,
  reviewPackageGenerationStep,
  validationChips,
} from "./multi-review-steps";
import { multiReviewFlowEdges, multiReviewFlowLayout } from "./multi-review-flow";
import { MultiReviewTab } from "./MultiReviewTab";

const timestamp = "2026-12-23T10:00:00.000Z";

function review(
  testing: Partial<MultiReviewTesting>,
  more: Partial<MultiReviewWorkflow> = {},
): MultiReviewWorkflow {
  return {
    version: 1,
    controller: "backend",
    id: "multi-tested",
    environmentId: "env-1",
    projectId: "project-1",
    targetBranch: "main",
    phase: "ready",
    reviewers: [{ id: "reviewer-1", agent: "claude", model: "opus", status: "completed" }],
    addressFindingsModel: { agent: "claude", model: "opus" },
    consolidatedReport: TEST_STRUCTURED_REVIEW_REPORT,
    createdAt: timestamp,
    updatedAt: timestamp,
    backendRevision: 3,
    testing: { order: "after-fixes", ...testing },
    ...more,
  } as MultiReviewWorkflow;
}

const addressed: Partial<MultiReviewWorkflow> = {
  phase: "interactive",
  addressFindingsLaunch: { kind: "default" },
  addressFindingsSession: {
    sessionKey: "fix",
    providerSessionId: "ps-fix",
    agent: "claude",
    model: "opus",
    status: "idle",
    startedAt: timestamp,
    completedAt: timestamp,
  } as MultiReviewWorkflow["addressFindingsSession"],
  stepRuntimes: { "address-findings": { startedAt: timestamp, completedAt: timestamp } },
};

function mount(workflow: MultiReviewWorkflow) {
  const answer = () => mock(async () => workflow);
  const commands = {
    address: answer(),
    retry: answer(),
    cancel: answer(),
    stopValidation: answer(),
    runTests: answer(),
    stopReviewer: answer(),
    restartStep: answer(),
    pauseStep: answer(),
    resumeStep: answer(),
    skipStep: answer(),
  };
  appCommandStore(multiReviewStore).getState().replaceWorkflow(workflow);
  renderInAppCommandScope(
    <MultiReviewTab
      data={{ environmentId: "env-1", workflowId: workflow.id, isLocal: true }}
      isActive
      hydrateWorkflow={mock(async () => workflow)}
      commands={commands}
    />,
  );
  return commands;
}

const inspector = () => within(screen.getByTestId("multi-review-inspector"));

beforeEach(() => {
  appCommandStore(multiReviewStore).setState({ workflows: new Map() });
});
afterEach(cleanup);

describe("step states", () => {
  test("the review package is done while the tests run in the same phase", () => {
    const testing = review({ active: true }, { ...addressed, phase: "preparing" });
    expect(reviewPackageGenerationStep(testing).state).toBe("complete");
    expect(addressFindingsStep(testing)).toEqual({ label: "Complete", state: "complete" });
    expect(multiReviewTestStep(testing)).toEqual({ label: "Choosing tests", state: "running" });
    expect(multiReviewTestStep({ ...testing, phase: "paused" })?.state).toBe("paused");
    expect(multiReviewTestStep({ ...testing, phase: "failed" })?.state).toBe("failed");
  });

  test("a step without room on the machine says so and stays in progress", () => {
    const tests = changeTests({
      capacityStop: { reason: "No room.", at: timestamp, retryAt: timestamp },
    });
    const waiting = review({ active: true, tests }, { ...addressed, phase: "preparing" });
    expect(multiReviewTestStep(waiting)).toEqual({ label: "Waiting for room", state: "running" });
    expect(multiReviewTestStep({ ...waiting, phase: "paused" })?.state).toBe("paused");
  });

  test.each([
    ["runner-lost", "Waiting for a new runner"],
    ["queue-broken", "Waiting for the test queue"],
    ["not-started", "Waiting to start again"],
  ] as const)("a step stopped by something else than a full machine: %s", (cause, label) => {
    const tests = changeTests({
      capacityStop: { reason: "It did not run.", at: timestamp, retryAt: timestamp, cause },
    });
    const waiting = review({ active: true, tests }, { ...addressed, phase: "preparing" });
    expect(multiReviewTestStep(waiting)).toEqual({ label, state: "running" });
  });

  test("a step whose runner does not answer says so", () => {
    const run = { runId: "run-1", headRef: "a".repeat(40), startedAt: timestamp, items: 1 };
    const tests = changeTests({
      runs: [{ ...run, lost: { tries: 0, retryAt: timestamp, since: timestamp } }],
    });
    const waiting = review({ active: true, tests }, { ...addressed, phase: "preparing" });
    expect(multiReviewTestStep(waiting)).toEqual({
      label: "Runner does not answer",
      state: "running",
    });
  });

  test("a review that validates first has no Test step", () => {
    const { testing: _testing, ...before } = review({});
    expect(multiReviewTestStep(before)).toBeNull();
    expect(addressFindingsStep(before).label).toBe("Ready to start");
  });

  test("a clean report and accepted findings skip the fixes", () => {
    expect(addressFindingsStep(review({ outcome: "passed", accepted: true })).label).toBe(
      "Findings accepted",
    );
    expect(
      addressFindingsStep(
        review({ outcome: "passed" }, { consolidatedReport: TEST_CLEAN_STRUCTURED_REVIEW_REPORT }),
      ).label,
    ).toBe("Nothing to fix");
  });

  test("the tests take their work from the fixes, or from a report that needs none", () => {
    const states = {
      package: "complete",
      reviewers: ["complete"],
      consolidation: "complete",
      fix: "not-started",
      test: "running",
      pr: "not-started",
    } as const;
    expect(multiReviewFlowEdges({ ...states, prFromConsolidation: true })).toMatchObject({
      prSource: "consolidation",
      intoTest: "active",
      intoPr: "pending",
    });
    expect(multiReviewFlowEdges(states).intoTest).toBe("pending");
    expect(multiReviewFlowEdges({ ...states, fix: "complete" }).intoTest).toBe("active");
  });

  test("the test column sits between Address Findings and the pull request", () => {
    const input = { width: 1_600, reviewerCount: 2, packageHasChips: false };
    const with_ = multiReviewFlowLayout({ ...input, hasTestStep: true });
    expect(with_.columns.fix).toBeLessThan(with_.columns.test!);
    expect(with_.columns.test!).toBeLessThan(with_.columns.pr);
    expect(with_.test!.x).toBe(with_.columns.test!);
    expect(multiReviewFlowLayout(input).test).toBeUndefined();
  });

  test("the pull request waits for the tests and says they passed", () => {
    const waiting = pullRequestStep({
      autoPr: true,
      launch: undefined,
      prUrl: null,
      prState: null,
      agentPhase: undefined,
      upstreamComplete: false,
      tested: true,
    });
    expect(waiting.label).toBe("The PR agent starts once the tests pass");
    expect(
      autoPrLaunchNotice({ state: "launched", requestId: "pr" }, false, "Tests passed").text,
    ).toStartWith("The tests passed");
    for (const ended of ["Tests need a look", "No tests ran"] as const)
      expect(
        autoPrLaunchNotice({ state: "launched", requestId: "pr" }, false, ended).text,
      ).not.toContain("passed");
  });
});

describe("the review tab", () => {
  test("shows which tests ran, why, and what was not covered", async () => {
    mount(
      review(
        { outcome: "passed", tests: changeTests() },
        { ...addressed, validationRun: testedRun() },
      ),
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Test/ }));
    expect(inspector().getByTestId("test-results-summary").textContent).toStartWith(
      "27 tests passed, 0 failed, 1 skipped.",
    );
    const list = inspector().getByTestId("pipeline-test-list").textContent ?? "";
    expect(list).toContain("Chosen: 2 of 5,208 test files and 1 check.");
    expect(list).toContain("Orkestrator: Uses src/totals.ts");
    expect(inspector().getByRole("region", { name: "Not covered" }).textContent).toContain(
      "Browser tests cannot be traced",
    );
  });

  test("a review that goes on with a check without a pass does not say its tests passed", async () => {
    const tests = changeTests({ rules: "required" });
    const gap = "It failed, and the cause stays unclear after one fix.";
    tests.items[0] = { ...tests.items[0]!, status: "failed", gap };
    const workflow = review(
      { outcome: "passed", tests },
      { ...addressed, validationRun: testedRun() },
    );
    expect(multiReviewTestStep(workflow)?.label).toBe("Tests need a look");
    mount(workflow);
    const node = await screen.findByRole("tab", { name: /Test, Tests need a look/ });
    expect(node.textContent).toContain("1 without a pass");
    fireEvent.click(node);
    const region = inspector().getByRole("region", { name: "Tests need a look" });
    expect(region.textContent).toContain(gap);
  });

  test("a chip for a command that ran no tests is not a passed one", () => {
    const run = testedRun();
    run.results[0] = { ...run.results[0]!, status: "passed", testsRun: 0, testSummary: undefined };
    expect(validationChips(run)?.[0]?.status).toBe("no-tests");
  });

  test("a review whose change needs no test does not look passed", async () => {
    mount(
      review(
        {
          outcome: "passed",
          tests: changeTests({ items: [], runs: [], notes: ["Only documentation changed."] }),
        },
        addressed,
      ),
    );
    const node = await screen.findByRole("tab", { name: /Test, No tests ran/ });
    expect(node.hasAttribute("data-flow-neutral")).toBe(true);
    fireEvent.click(node);
    expect(inspector().getByTestId("multi-review-test-step").textContent).toContain(
      "No tests ran. Only documentation changed.",
    );
  });

  test("a report with findings can go straight to its tests", async () => {
    const commands = mount(review({}));
    fireEvent.click((await screen.findAllByRole("button", { name: "Run tests" }))[0]!);
    await waitFor(() => expect(commands.runTests).toHaveBeenCalledWith("multi-tested", false));
    expect(commands.address).not.toHaveBeenCalled();
  });

  test("blocked tests say why and can be fixed or run again", async () => {
    const problem = "1 listed entry failed or gave no result: test `a.test.ts`.";
    const commands = mount(
      review(
        { outcome: "blocked", problem, tests: changeTests() },
        {
          ...addressed,
          autoPr: true,
          autoPrLaunch: { state: "skipped", requestId: "", message: `No PR. ${problem}` },
        },
      ),
    );
    expect((await screen.findByTestId("multi-review-auto-pr-notice")).textContent).toContain(
      "a.test.ts",
    );
    expect(screen.getByTestId("multi-review-phase").textContent).toContain(
      "Tests are not passing.",
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Run tests again" })[0]!);
    await waitFor(() => expect(commands.runTests).toHaveBeenCalledWith("multi-tested", false));
    fireEvent.click(screen.getByRole("button", { name: "Address failed tests" }));
    await waitFor(() => expect(commands.address).toHaveBeenCalledWith("multi-tested"));
  });

  test("passed tests can all run again", async () => {
    const commands = mount(review({ outcome: "passed", tests: changeTests() }, addressed));
    fireEvent.click((await screen.findAllByRole("button", { name: "Run all tests again" }))[0]!);
    await waitFor(() => expect(commands.runTests).toHaveBeenCalledWith("multi-tested", true));
  });

  const ended: Partial<MultiReviewWorkflow> = {
    engine: "graph",
    graphRun: { runId: "run", projectedRevision: 1, settled: true },
  };

  test.each([
    ["bespoke", {}],
    ["graph", ended],
  ] as const)("a failed Test step can be retried (%s engine)", async (_engine, fields) => {
    const commands = mount(
      review(
        { active: true, tests: changeTests() },
        { ...addressed, ...fields, phase: "failed", error: "The test runner was killed" },
      ),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Retry failed stage" }));
    await waitFor(() => expect(commands.retry).toHaveBeenCalledWith("multi-tested"));
  });

  test.each([
    ["bespoke", {}],
    ["graph", ended],
  ] as const)(
    "an Address Findings that could not start can be retried, restarted or skipped (%s engine)",
    async (_engine, fields) => {
      const failed = review(
        {},
        {
          ...fields,
          phase: "failed",
          error: "The agent could not start",
          addressFindingsLaunch: { kind: "default" },
        },
      );
      expect(addressFindingsStep(failed)).toEqual({ label: "Failed", state: "failed" });
      const commands = mount(failed);
      fireEvent.click(await screen.findByRole("button", { name: "Retry failed stage" }));
      await waitFor(() => expect(commands.retry).toHaveBeenCalledWith("multi-tested"));
      fireEvent.click(screen.getByRole("tab", { name: /^Address Findings/ }));
      fireEvent.click(inspector().getByRole("button", { name: "Skip" }));
      await waitFor(() =>
        expect(commands.skipStep).toHaveBeenCalledWith("multi-tested", "address-findings"),
      );
      fireEvent.click(inspector().getByRole("button", { name: "Restart" }));
      await waitFor(() =>
        expect(commands.restartStep).toHaveBeenCalledWith("multi-tested", "address-findings"),
      );
    },
  );

  test("a graph-engine review offers no control of the steps its run owned", async () => {
    mount(
      review(
        {},
        {
          ...ended,
          phase: "failed",
          error: "Node consolidate failed",
          consolidatedReport: undefined,
          stepRuntimes: { prepare: { startedAt: timestamp, completedAt: timestamp } },
        },
      ),
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Review package/ }));
    expectDomAbsent(inspector().queryByRole("button", { name: "Restart" }));
    expectDomAbsent(screen.queryByRole("button", { name: "Retry failed stage" }));
  });

  test("a list that could not run is explained once", async () => {
    const problem = "The test list is empty, but the change edits code.";
    mount(
      review({
        outcome: "blocked",
        problem,
        tests: { ...changeTests(), listProblem: problem },
      }),
    );
    fireEvent.click(await screen.findByRole("tab", { name: /Test/ }));
    expect(inspector().getAllByText(problem, { exact: false })).toHaveLength(1);
  });

  test("a graph-engine review controls its own Test step once its run ended", async () => {
    const commands = mount(
      review(
        { active: true, tests: changeTests() },
        {
          phase: "preparing",
          consolidatedReport: TEST_CLEAN_STRUCTURED_REVIEW_REPORT,
          engine: "graph",
          graphRun: { runId: "run", projectedRevision: 1, settled: true },
        },
      ),
    );
    // The running node is selected; the package offers no pause of its own.
    fireEvent.click(await screen.findByRole("tab", { name: /Test/ }));
    fireEvent.click(inspector().getByRole("button", { name: "Pause" }));
    await waitFor(() => expect(commands.pauseStep).toHaveBeenCalledWith("multi-tested", "prepare"));
    fireEvent.click(screen.getByRole("tab", { name: /Review package/ }));
    expectDomAbsent(inspector().queryByRole("button", { name: "Pause" }));
  });
});

test("the review package and Address Findings each show what their own report left out", async () => {
  const report = {
    complete: true,
    summary: "Fixed.",
    filesChanged: [],
    commandsRun: [],
    notes: [] as string[],
    limitations: [] as string[],
  };
  const keeping = (...limitations: string[]) =>
    keepDroppedEntries(report, collectRefusedEntries([], { ...report, limitations }));
  const prepared = Array.from({ length: 7 }, (_, index) => `Case ${index} is not tested.`);
  mount(
    review(
      {},
      {
        ...addressed,
        addressFindingsResult: keeping("No Windows machine."),
        reviewPackage: {
          kind: "file",
          id: "package-1",
          round: 1,
          preparedAt: timestamp,
          targetBranch: "main",
          baseRef: "origin/main",
          headRef: "HEAD",
          filePath: ".orkestrator/review-packages/package-1.json",
          sha256: "a".repeat(64),
          bytes: 2048,
          changedFileCount: 2,
          limitations: ["Nothing was tested.", ...keeping(...prepared).notes],
        },
      },
    ),
  );
  const shown = async (step: RegExp) => {
    fireEvent.click(await screen.findByRole("tab", { name: step }));
    return Array.from(
      inspector().getByTestId("kept-report-entries").querySelectorAll("li"),
      (item) => item.textContent,
    );
  };
  expect(await shown(/^Review package/)).toEqual(prepared.map((text) => `limitation: ${text}`));
  expect(await shown(/^Address Findings/)).toEqual(["limitation: No Windows machine."]);
});

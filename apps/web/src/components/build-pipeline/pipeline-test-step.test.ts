import { describe, expect, test } from "bun:test";
import type { PipelineValidationSummary } from "@orkestrator/protocol/build-pipeline";
import type { BuildPipeline, PipelineSession } from "@/stores/buildPipelineStore";
import {
  pipelineFlowModel,
  pipelineRestartableReviewerId,
  pipelineSkipAction,
  type PipelineFlowModel,
  type PipelineFlowNode,
} from "./pipeline-flow";
import { laterPhaseLabel, laterStepTitle, runHasFailure } from "./pipeline-test-step";
import {
  build,
  changeTests,
  CREATED,
  session,
  testsLastBuild,
  validationRun,
} from "./pipeline-test-fixture";

const at = (seconds: number) => new Date(Date.parse(CREATED) + seconds * 1_000).toISOString();
const run = (id: string, start: number, overrides: Parameters<typeof validationRun>[0] = {}) =>
  validationRun({
    id,
    status: "completed",
    startedAt: at(start),
    completedAt: at(start + 30),
    ...overrides,
  });
const archived = (
  runId: string,
  start: number,
  overrides: Partial<PipelineValidationSummary> = {},
): PipelineValidationSummary => ({
  runId,
  iteration: 0,
  status: "completed",
  headRef: "b".repeat(40),
  startedAt: at(start),
  completedAt: at(start + 30),
  commands: [],
  ...overrides,
});
const live = (key: string, phase: PipelineSession["phase"], start: number) =>
  session(phase, key, start, { status: "running", completedAt: undefined });

/** Step titles left to right, without the ticket, the status nodes and the setup. */
function steps(model: PipelineFlowModel): string[] {
  const byId = new Map(model.nodes.map((node) => [node.id, node]));
  return model.columns
    .flatMap((column) => column.nodeIds.map((id) => byId.get(id)!))
    .filter((node) => !["ticket", "setup", "pr", "notes"].includes(node.kind))
    .map((node) => node.title);
}
const flow = (pipeline: BuildPipeline) => pipelineFlowModel(pipeline, null);
const testNodes = (pipeline: BuildPipeline) => flow(pipeline).nodes.filter((node) => node.testStep);

describe("a build that tests after its fixes", () => {
  test("shows Test after Review from the start, and nothing between Build and Review", () => {
    const model = flow(testsLastBuild({ phase: "building", sessions: [live("b", "build", 1)] }));
    expect(steps(model).slice(0, 4)).toEqual(["Build", "Review", "Test", "Verify"]);
    expect(model.nodes.find((node) => node.testStep)).toMatchObject({ placeholder: true });
  });

  test("keeps the other order's steps where they were", () => {
    const model = flow(build({ phase: "building", sessions: [live("b", "build", 1)] }));
    expect(steps(model)).not.toContain("Test");
    expect(model.nodes.some((node) => node.testStep)).toBe(false);
  });

  test("goes from a clean review to Test without a Fix step", () => {
    const pipeline = testsLastBuild({
      phase: "preparing-package",
      sessions: [session("build", "b", 1), session("review", "r", 60)],
      currentSessionIndex: 1,
      validationRun: run("run-1", 120, { status: "running", completedAt: undefined }),
      changeTests: changeTests({ status: "running" }),
    });
    expect(steps(flow(pipeline)).slice(0, 3)).toEqual(["Build", "Review", "Test"]);
    expect(testNodes(pipeline)).toMatchObject([
      { state: "running", hasValidation: true, id: "validation:run-1" },
    ]);
    expect(testNodes(pipeline)[0]!.changeTests).toBe(pipeline.changeTests!);
  });

  test("names both repair stages Fix and does not draw a second review", () => {
    const pipeline = testsLastBuild({
      phase: "verifying",
      iteration: 1,
      sessions: [
        session("build", "b", 1),
        session("review", "r", 60),
        session("address-findings", "a", 120),
        session("verify", "v1", 300),
        session("rework", "f", 360, { iteration: 1 }),
        live("v2", "verify", 600),
      ],
      currentSessionIndex: 5,
      validationHistory: [archived("run-1", 200)],
      validationRun: run("run-2", 500),
      changeTests: changeTests(),
    });
    const titles = steps(flow(pipeline));
    expect(titles.filter((title) => /^(Build|Review|Fix|Test)/.test(title))).toEqual([
      "Build",
      "Review",
      "Fix",
      "Test",
      "Fix 2",
      "Test 2",
    ]);
    const [first, second] = testNodes(pipeline);
    expect(first).toMatchObject({ state: "complete" });
    expect(first!.changeTests).toBeUndefined();
    expect(second!.changeTests).toBe(pipeline.changeTests!);
  });

  test("shows a run that was cut off and the one that finished it as one Test step", () => {
    const pipeline = testsLastBuild({
      phase: "verifying",
      sessions: [session("build", "b", 1), session("review", "r", 60), live("v", "verify", 400)],
      currentSessionIndex: 2,
      validationHistory: [
        archived("run-1", 120, { status: "failed", error: "Stopped at its time limit" }),
      ],
      validationRun: run("run-2", 220),
      changeTests: changeTests(),
    });
    expect(testNodes(pipeline)).toMatchObject([
      { id: "validation:run-2", title: "Test", state: "complete", startedAt: at(120) },
    ]);
    expect(testNodes(pipeline)[0]!.error).toBeUndefined();
  });

  test("shows a Test step even when every result still applied", () => {
    const pipeline = testsLastBuild({
      phase: "verifying",
      sessions: [session("build", "b", 1), session("review", "r", 60), live("v", "verify", 120)],
      currentSessionIndex: 2,
      changeTests: changeTests({ runs: [] }),
    });
    expect(testNodes(pipeline)).toMatchObject([
      { id: "test:v", state: "complete", placeholder: false },
    ]);
  });

  test.each([
    ["checking the list", { phase: "preparing-package" }, "running"],
    ["paused", { phase: "paused", pausedFromPhase: "preparing-package" }, "paused"],
    [
      "stopped",
      {
        phase: "failed",
        error: "The list is empty",
        failureContext: { phase: "preparing-package", kind: "stage-error" },
      },
      "failed",
    ],
  ] as const)("shows the step while it is %s before its first run", (_name, fields, state) => {
    const pipeline = testsLastBuild({
      sessions: [session("build", "b", 1), session("review", "r", 60)],
      currentSessionIndex: 1,
      ...(fields as Partial<BuildPipeline>),
    });
    const nodes = testNodes(pipeline);
    expect(nodes).toMatchObject([{ state, placeholder: false }]);
    expect(nodes[0]!.error).toBe(state === "failed" ? "The list is empty" : undefined);
  });

  test("a finished run whose list has a failure left is a failed step", () => {
    const failing = changeTests();
    failing.items[0]!.status = "failed";
    const pipeline = testsLastBuild({
      phase: "reworking",
      sessions: [session("build", "b", 1), session("review", "r", 60), live("f", "rework", 200)],
      currentSessionIndex: 2,
      validationRun: run("run-1", 120),
      changeTests: failing,
    });
    expect(testNodes(pipeline)[0]).toMatchObject({ state: "failed" });
  });

  test("offers no skip on Test and says where skipping a fix leads", () => {
    const testing = testsLastBuild({
      phase: "preparing-package",
      sessions: [session("build", "b", 1), session("review", "r", 60)],
      currentSessionIndex: 1,
      validationRun: run("run-1", 120, { status: "running", completedAt: undefined }),
    });
    expect(pipelineSkipAction(testing, testNodes(testing)[0]!)).toBeNull();
    const fixing = testsLastBuild({
      phase: "addressing-findings",
      sessions: [session("build", "b", 1), live("a", "address-findings", 60)],
      currentSessionIndex: 1,
    });
    const fix = flow(fixing).nodes.find((node) => node.kind === "address")!;
    expect(pipelineSkipAction(fixing, fix)?.label).toBe("Skip to tests");
  });

  test("a reviewer is rerun only while the package is still the review's", () => {
    const pipeline = (id: string) =>
      testsLastBuild({
        phase: "verifying",
        reviewPackage: { id, kind: "standard" } as unknown as BuildPipeline["reviewPackage"],
      });
    const node: PipelineFlowNode = {
      id: "reviewer",
      kind: "reviewer",
      title: "Reviewer 1",
      state: "complete",
      placeholder: false,
      session: session("review", "r1", 60),
    };
    expect(pipelineRestartableReviewerId(pipeline("review-package-1"), node)).toBe("r1");
    expect(pipelineRestartableReviewerId(pipeline("change-tests-1"), node)).toBeNull();
  });

  test("words the phases for this order only", () => {
    const later = testsLastBuild({});
    expect(laterPhaseLabel(later, "preparing-package", "now")).toBe("Testing");
    expect(laterPhaseLabel(later, "reworking", "retry")).toBe("Retry fix stage");
    expect(laterPhaseLabel(later, "building", "now")).toBeUndefined();
    expect(laterPhaseLabel(build({}), "preparing-package", "now")).toBeUndefined();
    expect(laterStepTitle(build({}), "prepare")).toBeUndefined();
  });
});

test("a command that ran no tests is a failure of the run only where checks are required", () => {
  const [result] = validationRun({ status: "completed" }).results;
  const results = [{ ...result!, status: "passed" as const, testsRun: 0, testSummary: undefined }];
  expect(runHasFailure({ results }, true)).toBe(true);
  expect(runHasFailure({ results }, false)).toBe(false);
  expect(runHasFailure({ results: [{ ...results[0]!, testsRun: 3 }] }, true)).toBe(false);
});

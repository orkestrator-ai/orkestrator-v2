import { afterEach, describe, expect, test } from "bun:test";
import type { GraphRun } from "@orkestrator/protocol/graphs/run";
import type { PersistedMultiReviewWorkflow } from "../../models.js";
import type { BuildPipelineStanding } from "../../storage/index.js";
import { environment, Machine, useLedgers } from "./sources-test-support.js";
import { WorkflowsSource } from "./workflows.js";

const ledgers = useLedgers();
afterEach(() => ledgers.cleanup());

const build = (more: Partial<BuildPipelineStanding> = {}): BuildPipelineStanding => ({
  id: "b1",
  projectId: "p1",
  environmentId: "e1",
  phase: "building",
  working: true,
  cancelled: false,
  attempt: "0:1",
  ...more,
});
const review = (snapshot: Record<string, unknown>) =>
  ({ id: "r1", environmentId: "e1", snapshot }) as unknown as PersistedMultiReviewWorkflow;
const run = (more: Partial<GraphRun> = {}) =>
  ({
    id: "g1",
    projectId: "p1",
    environmentId: "e1",
    status: "running",
    mock: false,
    activations: [],
    ...more,
  }) as unknown as GraphRun;

async function start() {
  const machine = new Machine();
  machine.environments = [environment("e1")];
  const source = new WorkflowsSource(machine.host);
  const followed = await ledgers.follow(source);
  await followed.sweep();
  const results = async () =>
    (await followed.sweep()).map((event) => `${event.facts.kind} ${event.facts.result}`);
  return { machine, source, results, ...followed };
}

describe("workflow finished", () => {
  test("builds: each end once, and again after a restart of the build", async () => {
    const { machine, results } = await start();
    machine.builds = [build()];
    expect(await results()).toEqual([]);
    machine.builds = [build({ phase: "failed" })];
    expect(await results()).toEqual(["build failed"]);
    expect(await results()).toEqual([]);
    machine.builds = [build({ phase: "failed", attempt: "0:2" })];
    expect(await results()).toEqual(["build failed"]);
    machine.builds = [build({ phase: "failed", attempt: "0:2", cancelled: true })];
    expect(await results()).toEqual(["build cancelled"]);
    machine.builds = [build({ phase: "complete", attempt: "0:3" })];
    expect(await results()).toEqual(["build completed"]);
  });

  test("reviews: the report, then the fix", async () => {
    const { machine, results } = await start();
    const reviewSession = { sessionKey: "s", startedAt: "a", completedAt: "b" };
    machine.reviews = [review({ phase: "reviewing", reviewers: [] })];
    expect(await results()).toEqual([]);
    machine.reviews = [review({ phase: "ready", reviewSession })];
    expect(await results()).toEqual(["review report-ready"]);
    expect(await results()).toEqual([]);
    const fix = { sessionKey: "f", startedAt: "c" };
    machine.reviews = [
      review({ phase: "interactive", addressFindingsSession: { ...fix, status: "running" } }),
    ];
    expect(await results()).toEqual([]);
    machine.reviews = [
      review({ phase: "interactive", addressFindingsSession: { ...fix, status: "idle" } }),
    ];
    expect(await results()).toEqual(["review completed"]);
    expect(await results()).toEqual([]);
  });

  test("a review that tests after its fixes ends with its tests, and again when they rerun", async () => {
    const { machine, results } = await start();
    const reviewSession = { sessionKey: "s", startedAt: "a", completedAt: "b" };
    const ready = (testing: object) => [
      review({ phase: "ready", reviewSession, testing: { order: "after-fixes", ...testing } }),
    ];
    // The clean report goes on to its tests.
    machine.reviews = ready({});
    expect(await results()).toEqual([]);
    machine.reviews = ready({ outcome: "blocked", completedAt: "2026-12-23T10:00:00.000Z" });
    expect(await results()).toEqual(["review failed"]);
    expect(await results()).toEqual([]);
    machine.reviews = ready({ outcome: "passed", completedAt: "2026-12-23T10:05:00.000Z" });
    expect(await results()).toEqual(["review completed"]);
  });

  test("graph runs, but not the one a review is a view of, nor a mock", async () => {
    const { machine, results } = await start();
    const finished = { status: "complete", finishedAt: "2026-12-23T10:00:00.000Z" } as const;
    machine.runs = [
      run(finished),
      run({ ...finished, id: "g2" }),
      run({ ...finished, id: "g3", mock: true }),
    ];
    machine.reviews = [review({ phase: "cancelled", graphRun: { runId: "g2" } })];
    expect((await results()).sort()).toEqual(["graph completed", "review cancelled"]);
  });

  test("says from when on it can have ended", async () => {
    const { machine, sweep } = await start();
    const [early, late] = ["2026-12-23T10:00:00.000Z", "2026-12-23T10:05:00.000Z"];
    machine.runs = [run({ status: "complete", finishedAt: late })];
    machine.builds = [build({ phase: "complete", endedAfter: early })];
    machine.reviews = [
      review({
        phase: "completed",
        reviewSession: { completedAt: early },
        addressFindingsSession: { completedAt: late },
      }),
    ];
    const times = (await sweep()).map((event) => [event.facts.kind, event.occurredAt]);
    expect(Object.fromEntries(times)).toEqual({ build: early, review: late, graph: late });
  });

  test("knows a workflow an automation launched", async () => {
    const { machine, sweep, ledger } = await start();
    ledger.recordCauses(["run:g1"], ["job-1"], machine.now);
    machine.runs = [run({ status: "failed", finishedAt: "x" })];
    const [event] = await sweep();
    expect(event).toMatchObject({ chain: ["job-1"], summary: "Graph run in “env e1” failed" });
  });

  test("offers running workflows first", async () => {
    const { machine, source } = await start();
    machine.builds = [build({ id: "b0", phase: "complete" }), build()];
    expect((await source.choices("workflow", {})).map((item) => item.value)).toEqual(["b1", "b0"]);
    expect(await source.label("workflow", "b1")).toBe("Build pipeline in env e1");
    expect(await source.exists("workflow", "nope")).toBe(false);
    expect(await source.label("workflow", "b1", { projectId: "p2" })).toBeNull();
    expect(await source.exists("workflow", "b1", { projectId: "p2" })).toBe(false);
    expect(await source.exists("workflow", "b1", { projectId: "p1" })).toBe(true);
  });
});

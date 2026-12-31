/**
 * A graph-engine Multi Review that runs its tests before the reviewers, whose
 * environment does not say how they are doing. The graph's own validation node
 * runs for real, over a fake worker.
 */
import { afterEach, expect, test } from "bun:test";
import { graphBuiltInType } from "@orkestrator/protocol/graphs/types";
import {
  isMultiReviewWorkflow,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import type { ReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import { multiReviewStatus } from "../coordinator/index.js";
import {
  GRAPH_REVIEW_HEAD,
  graphReviewReport,
  graphReviewWorld,
  type GraphReviewWorld,
} from "./graph-test-support.js";

const TIMED_OUT = "Command timed out after 20000ms";
const worlds: GraphReviewWorld[] = [];

afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});

/** A review that nobody could ask about its tests, up to the limit. */
async function stoppedReview() {
  const world = await graphReviewWorld({ realSystemNodes: true });
  worlds.push(world);
  world.fakes.scripts.set("plan", ({ port }) =>
    port === "plan"
      ? {
          ...(graphBuiltInType("validation-plan@2")!.example as object),
          headRef: GRAPH_REVIEW_HEAD,
        }
      : { branch: "change", headRef: GRAPH_REVIEW_HEAD, baseRef: null },
  );
  for (const node of ["review", "consolidate"])
    world.fakes.scripts.set(node, ({ port }) =>
      port === "report" ? graphReviewReport() : undefined,
    );
  world.commands.onCommand = (command) => {
    if (command === "status_review_validation") throw new Error(TIMED_OUT);
    return undefined;
  };
  const { id } = await world.start();
  const stopped = await world.drive(id, ({ phase }) => phase !== "preparing");
  /** The runs a command was sent for, each once. */
  const runsOf = (command: string) => [
    ...new Set(
      world.commands.calls
        .filter((call) => call.command === command)
        .map(({ args }) => (args.run as ReviewValidationRun).id),
    ),
  ];
  return { world, id, stopped, runsOf };
}

const reviewerStates = ({ reviewers }: MultiReviewWorkflow) =>
  reviewers.map(({ status }) => status);

test("pauses at the limit, and says so where a review of the other engine does", async () => {
  const { world, id, stopped, runsOf } = await stoppedReview();
  expect(stopped).toMatchObject({
    phase: "paused",
    pausedStep: "prepare",
    pausedFromPhase: "preparing",
    validationRun: { status: "running", unread: { exhausted: true } },
  });
  expect(isMultiReviewWorkflow(stopped)).toBe(true);
  expect(stopped.error).toContain(TIMED_OUT);
  expect(stopped.error).toContain("Resume to ask again");
  expect(reviewerStates(stopped)).toEqual(["pending", "pending"]);
  expect(multiReviewStatus(stopped, id)).toMatchObject({ state: "paused", tone: "attention" });
  // The tests may still run, so nobody stopped them.
  expect(runsOf("start_review_validation")).toEqual([stopped.validationRun!.id]);
  expect(world.commands.count("cancel_review_validation")).toBe(0);
  // Only Resume works on it: the other steps belong to the graph run.
  await expect(world.service.restartStep(id, "prepare")).rejects.toThrow();
});

test("Resume goes on with the same test run, up to a finished review", async () => {
  const { world, id, stopped, runsOf } = await stoppedReview();
  world.commands.onCommand = undefined;
  const resumed = await world.service.resumeStep(id, "prepare");
  expect(resumed.error).toBeUndefined();
  expect(resumed.pausedStep).toBeUndefined();
  const done = await world.settle(id);
  expect(done.phase).toBe("ready");
  expect(done.error).toBeUndefined();
  expect(done.reviewPackage).toBeDefined();
  expect(reviewerStates(done)).toEqual(["completed", "completed"]);
  expect(runsOf("start_review_validation")).toEqual([stopped.validationRun!.id]);
  expect(world.commands.validations.size).toBe(1);
  // The preparation agent had finished, so it did not work again.
  expect(world.fakes.callsOf("start", "plan")).toHaveLength(1);
});

test("a second limit after Resume pauses it again, and is news again", async () => {
  const { world, id, stopped } = await stoppedReview();
  // The tests go on: the worker settles them on no read, as one still running would.
  world.commands.validationReadsToSettle = Number.POSITIVE_INFINITY;
  await world.service.resumeStep(id, "prepare");
  const again = await world.drive(id, ({ phase }) => phase !== "preparing");
  expect(again).toMatchObject({
    phase: "paused",
    validationRun: { id: stopped.validationRun!.id },
  });
  expect(multiReviewStatus(again, id)!.key).not.toBe(multiReviewStatus(stopped, id)!.key);
});

test("cancelling the paused review stops the tests it left alone", async () => {
  const { world, id, stopped, runsOf } = await stoppedReview();
  await world.service.cancel(id);
  const ended = await world.drive(id, ({ phase }) => phase === "cancelled");
  expect(runsOf("cancel_review_validation")).toEqual([stopped.validationRun!.id]);
  expect(world.commands.validations.get(stopped.validationRun!.id)!.status).toBe("cancelled");
  expect(reviewerStates(ended)).toEqual(["cancelled", "cancelled"]);
});

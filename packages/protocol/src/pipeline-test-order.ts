/**
 * When a project's build pipelines run their tests.
 *
 * - `after-fixes` (the default): Build, Review, Fix, Test, Verify, PR. Build
 *   and Fix hand over the tests the change needs; Orkestrator checks the list
 *   and runs it once, after the fixes.
 * - `before-review`: the project's full validation runs before every review.
 *
 * The choice is `pipelineTestOrder` in the project's repository settings;
 * absent is the default, for new and existing projects alike. A build records
 * its order when it starts (`BuildPipeline.testOrder`) and keeps it, so a
 * build that was running before this setting existed keeps the order it had.
 *
 * Browser-safe. See `docs/architecture/test-step.md`.
 */

export const PIPELINE_TEST_ORDERS = ["after-fixes", "before-review"] as const;

export type PipelineTestOrder = (typeof PIPELINE_TEST_ORDERS)[number];

export const DEFAULT_PIPELINE_TEST_ORDER: PipelineTestOrder = "after-fixes";

export const PIPELINE_TEST_ORDER_LABELS: Record<PipelineTestOrder, string> = {
  "after-fixes": "Only the tests a change needs, after the fixes",
  "before-review": "Full validation before every review",
};

/** One explanation per order, shown beside the choice. */
export const PIPELINE_TEST_ORDER_DESCRIPTIONS: Record<PipelineTestOrder, string> = {
  "after-fixes":
    "Build, Review, Fix, Test, Verify, PR. Build and Fix list the tests the change needs, Orkestrator adds any it finds missing, and they run once after the fixes. Faster, but tests nothing links to the change do not run.",
  "before-review":
    "Build, Validate, Review, Fix, Verify, PR. The project's full validation runs before each review, and again in every further round. Slower, but it covers the whole project.",
};

export function isPipelineTestOrder(value: unknown): value is PipelineTestOrder {
  return value === "after-fixes" || value === "before-review";
}

/** The order a new build of a project takes. A missing or unreadable choice is the default. */
export function resolvePipelineTestOrder(
  repository: { pipelineTestOrder?: unknown } | null | undefined,
): PipelineTestOrder {
  return isPipelineTestOrder(repository?.pipelineTestOrder)
    ? repository.pipelineTestOrder
    : DEFAULT_PIPELINE_TEST_ORDER;
}

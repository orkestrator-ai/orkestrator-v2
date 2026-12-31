/**
 * A graph-engine Multi Review whose environment did not say how the tests are
 * doing, up to the limit (`validation-status.ts`).
 *
 * Its `package` node fails then, and with it the run, which leaves the tests
 * alone. The record shows that as the pause a bespoke review takes: it carries the
 * test run, so a cancel stops it, and Resume restarts the node. A new attempt
 * finds the run in the effect journal and goes on with it (`graph/system-validation.ts`).
 */
import type { GraphArtifact, GraphRun, NodeActivation } from "@orkestrator/protocol/graphs/run";
import {
  isReviewValidationPlan,
  newReviewValidationRun,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import type { GraphEffectsStorage } from "../storage/index.js";
import { isUnreadMessage, MAX_UNREAD_TRIES } from "./validation-status.js";

/** The template's node that runs the tests and seals the package. */
const PACKAGE_NODE = "package";

export interface GraphUnreadStop {
  /** The test run nobody could ask about, as the review's record keeps it. */
  run: ReviewValidationRun;
  message: string;
}

/** The activation that ended the run at the limit, or undefined when something else did. */
export function unreadGraphActivation(
  run: Pick<GraphRun, "status" | "activations">,
): NodeActivation | undefined {
  if (run.status !== "failed") return undefined;
  const latest = run.activations
    .filter(({ nodeId, state }) => nodeId === PACKAGE_NODE && state !== "superseded")
    .sort((left, right) => right.attempt - left.attempt)[0];
  return latest?.state === "failed" && isUnreadMessage(latest.error) ? latest : undefined;
}

/** What the review keeps of such a stop; undefined leaves it the failure it is. */
export async function readGraphUnreadStop(
  run: GraphRun,
  read: (artifactId: string) => Promise<GraphArtifact | null>,
  effects: Pick<GraphEffectsStorage, "listGraphEffects">,
): Promise<GraphUnreadStop | undefined> {
  const activation = unreadGraphActivation(run);
  if (!activation) return undefined;
  const effect = (await effects.listGraphEffects(run.id)).find(
    (entry) =>
      entry.activation === activation.key &&
      entry.state === "failed" &&
      isUnreadMessage(entry.error),
  );
  const { validationRunId, startedAt } = effect?.data ?? {};
  const planId = activation.inputs.plan;
  if (
    typeof validationRunId !== "string" ||
    typeof startedAt !== "string" ||
    typeof planId !== "string"
  )
    return undefined;
  const artifact = await read(planId);
  const plan = artifact && "value" in artifact.body ? artifact.body.value : undefined;
  if (!isReviewValidationPlan(plan)) return undefined;
  return {
    message: activation.error!,
    run: {
      ...newReviewValidationRun(validationRunId, plan),
      status: "running",
      startedAt,
      unread: {
        tries: MAX_UNREAD_TRIES,
        // Tells this stop from a later one.
        retryAt: activation.finishedAt ?? run.updatedAt,
        exhausted: true,
      },
    },
  };
}

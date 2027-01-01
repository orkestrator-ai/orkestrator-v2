/**
 * Backend command behind the main coordinator's `resume_multi_review`: what
 * Resume in the review's tab does, for a review that paused by itself
 * (docs/architecture/coordinator.md, "Resuming a paused Multi Review").
 *
 * The coordinator names only the review; the paused step is on its record. A
 * review a person paused stays paused unless the user's own message in this turn
 * asks for it (`userAsked`, accepted only inside a turn the user started). On a
 * connected machine the same `resume_multi_review_step` runs there.
 */
import { resumeCoordinatorMultiReviewCommand } from "@orkestrator/protocol/contract/domains/coordinator";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import {
  multiReviewPausedByUser,
  type MultiReviewStepKind,
  type MultiReviewWorkflow,
} from "@orkestrator/protocol/multi-review";
import { randomUUID } from "node:crypto";

import { normalizedWorkflow } from "../build-pipeline/control-workflow-summary.js";
import {
  assertCoordinatorMayActOnEnvironment,
  coordinatorCaller,
  type CoordinatorCaller,
} from "../coordinator/index.js";
import type { CommandContext } from "./context.js";
import { asNonBlankString } from "./helpers.js";
import { coordinatorNodeTarget, withRetryAdvice } from "./registry-coordinator-nodes.js";
import { userTurnActive } from "./registry-home-delegation.js";
import type { CommandRegistrar } from "./registry-types.js";

const NOTHING_RESUMED = "Nothing was resumed.";

/** Why a review in this state was not resumed, and what goes on from it. */
export function multiReviewResumeRefusal(workflow: Record<string, unknown>): string {
  const phase = typeof workflow.phase === "string" ? workflow.phase : "unknown";
  const state = `This Multi Review is ${phase}, not paused. ${NOTHING_RESUMED}`;
  switch (phase) {
    case "preparing":
    case "reviewing":
    case "consolidating":
    case "addressing-findings":
      return `${state} It is already running; no action is needed.`;
    case "ready":
      return `${state} Its report is waiting: address the findings with address_multi_review.`;
    case "interactive":
      return `${state} The review has finished and its Address Findings session has the report; read it with get_multi_review.`;
    case "completed":
      return `${state} It has finished; read its result with get_multi_review.`;
    case "cancelling":
    case "cancelled":
      return `${state} A cancelled review cannot go on. If you did not cancel it yourself, the user did: do not start another unless the user asks.`;
    case "failed":
      return `${state} Read its error with get_multi_review and tell the user: they restart the failed step in the review's tab, which keeps what finished. Starting over means cancel_multi_review, then launch_multi_review.`;
    default:
      return `${state} Read it with get_multi_review.`;
  }
}

const USER_PAUSED = `The user paused this Multi Review by hand, so it stays paused. ${NOTHING_RESUMED}`;

/** Refuses a person's pause unless the user asks, in the turn that is running, to end it. */
async function assertUserAsked(
  context: CommandContext,
  caller: CoordinatorCaller,
  scope: unknown,
  userAsked: boolean,
): Promise<void> {
  if (!userAsked) {
    throw new Error(
      `${USER_PAUSED} Ask the user before going on. When their own message in this turn asks to resume it, call again with userAsked true.`,
    );
  }
  const workspace = await context.storage.coordinators.getCoordinatorWorkspaceById(
    caller.coordinatorId,
  );
  const conversation = workspace?.conversations.find((item) => item.id === caller.conversationId);
  // A scheduled fire carries the origin of the turn that set it, which is not this one.
  const ownTurn = !(scope as { turnOrigin?: unknown }).turnOrigin;
  if (!ownTurn || !workspace || !conversation || !userTurnActive(context, workspace, conversation))
    throw new Error(
      `${USER_PAUSED} userAsked counts only in a turn the user started with their own message; ask them to send one.`,
    );
}

/**
 * Status updates about the resumed review reach this coordinator as for a
 * running one: a follow that had ended is reopened, and a review it does not
 * follow yet is followed from here. Returns whether the calling conversation
 * is the one that hears.
 */
async function followResumed(
  context: CommandContext,
  caller: CoordinatorCaller,
  workflowId: string,
  nodeId: string | undefined,
): Promise<boolean> {
  const { coordinators } = context.storage;
  const follows = (await coordinators.listCoordinatorWorkflowAssociations(caller.projectId)).filter(
    (item) =>
      item.kind === "multi-review" &&
      item.resourceId === workflowId &&
      item.nodeId === nodeId &&
      item.coordinatorId === caller.coordinatorId,
  );
  if (follows.length === 0) {
    await coordinators.saveCoordinatorWorkflowAssociation({
      id: randomUUID(),
      ...caller,
      kind: "multi-review",
      resourceId: workflowId,
      ...(nodeId ? { nodeId } : {}),
      requestId: `resume:${nodeId ?? "local"}:${workflowId}`,
      createdAt: new Date().toISOString(),
    });
  } else {
    await coordinators.updateCoordinatorWorkflowAssociations(
      follows.map((follow) => ({
        associationId: follow.id,
        mutate: (association: CoordinatorWorkflowAssociation) => {
          if (!association.terminalNotifiedAt) return false;
          delete association.terminalNotifiedAt;
          delete association.lastNotifiedRevision;
          delete association.statusNotice;
          return true;
        },
      })),
    );
  }
  // What was last read of another machine still says paused. One more read of it
  // does not hold up the answer: the sweep repeats it.
  if (nodeId)
    void context.coordinators?.statusWakes
      .observeWorkflow("multi-review", workflowId, nodeId)
      .catch(() => undefined);
  return (
    follows.length === 0 ||
    follows.some((item) => !item.pending && item.conversationId === caller.conversationId)
  );
}

export function registerCoordinatorReviewResume(register: CommandRegistrar): void {
  register(resumeCoordinatorMultiReviewCommand, async (args, context) => {
    const caller = await coordinatorCaller(args.scope, context);
    const input = (args.input ?? {}) as Record<string, unknown>;
    const workflowId = asNonBlankString(input.workflowId, "workflowId").trim();
    const nodeId =
      input.nodeId === undefined ? undefined : asNonBlankString(input.nodeId, "nodeId").trim();
    const remote =
      nodeId && (await context.nodes?.status())?.nodeId !== nodeId
        ? await coordinatorNodeTarget(context, caller, nodeId)
        : undefined;
    const workflow = normalizedWorkflow(
      remote
        ? await remote.call<unknown>("get_multi_review_workflow", { workflowId })
        : await context.storage.getMultiReviewWorkflow(workflowId),
    );
    if (!workflow || workflow.projectId !== (remote?.projectId ?? caller.projectId))
      throw new Error("Multi Review not found in this project");
    await assertCoordinatorMayActOnEnvironment(
      context,
      caller,
      asNonBlankString(workflow.environmentId, "environmentId"),
      remote,
    );
    if (workflow.phase !== "paused") throw new Error(multiReviewResumeRefusal(workflow));
    const userPaused = multiReviewPausedByUser(workflow as unknown as MultiReviewWorkflow);
    if (userPaused) await assertUserAsked(context, caller, args.scope, input.userAsked === true);
    // The review's own machine checks the step again before it goes on.
    const step = asNonBlankString(workflow.pausedStep, "pausedStep") as MultiReviewStepKind;
    let resumed: Pick<MultiReviewWorkflow, "phase" | "error">;
    if (remote) {
      resumed = await withRetryAdvice("Read it with get_multi_review and the same nodeId.", () =>
        remote.call<MultiReviewWorkflow>(
          "resume_multi_review_step",
          { workflowId, kind: step },
          `resume_multi_review_step:${workflowId}`,
        ),
      );
    } else {
      if (!context.multiReviews) throw new Error("Multi Review supervisor is unavailable");
      resumed = await context.multiReviews.resumeStep(workflowId, step, !userPaused);
    }
    // Work that could not be stopped keeps it paused, with the reason on the record.
    if (resumed.phase === "paused")
      throw new Error(resumed.error ?? "The Multi Review is still paused; try again.");
    return {
      workflowId,
      step,
      phase: resumed.phase,
      ...(remote ? { nodeId: remote.nodeId } : {}),
      followed: await followResumed(context, caller, workflowId, remote?.nodeId),
    };
  });
}

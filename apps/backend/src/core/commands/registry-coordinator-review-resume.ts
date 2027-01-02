/**
 * Backend command behind the main coordinator's `resume_multi_review`: what
 * Resume in the review's tab does, for a review that paused by itself
 * (docs/architecture/coordinator.md, "Resuming a paused Multi Review").
 *
 * The coordinator names only the review; the paused step is on its record. A
 * review a person paused stays paused unless the user's own message in this turn
 * asks for it (`userAsked`, accepted only inside a turn the user started). On a
 * connected machine `resume_controller_multi_review` does the same there, so a
 * pause the user makes meanwhile is kept on either.
 *
 * The follow is reserved before the resume is sent and completed after it, so
 * no review goes on that nobody here would hear about.
 */
import {
  resumeControllerMultiReviewCommand,
  resumeCoordinatorMultiReviewCommand,
} from "@orkestrator/protocol/contract/domains/coordinator";
import type { CoordinatorWorkflowAssociation } from "@orkestrator/protocol/coordinator";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import {
  isMultiReviewStepControlInput,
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
import { coordinatorNodeTarget } from "./registry-coordinator-nodes.js";
import { userTurnActive } from "./registry-home-delegation.js";
import type { CommandRegistrar } from "./registry-types.js";

const log = createLogger("coordinator");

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

/** The review to resume, and where it is (`nodeId`; absent for this machine). */
interface ResumedReview {
  workflowId: string;
  nodeId: string | undefined;
}

/** One per review: a receipt a cut-off call left is found again under it. */
const resumeRequestId = ({ workflowId, nodeId }: ResumedReview) =>
  `resume:${nodeId ?? "local"}:${workflowId}`;

/** What this coordinator follows of the review: its live or ended follows, and unconfirmed ones. */
async function reviewFollows(
  context: CommandContext,
  caller: CoordinatorCaller,
  review: ResumedReview,
) {
  const all = (
    await context.storage.coordinators.listCoordinatorWorkflowAssociations(caller.projectId)
  ).filter(
    (item) =>
      item.kind === "multi-review" &&
      item.resourceId === review.workflowId &&
      item.nodeId === review.nodeId &&
      item.coordinatorId === caller.coordinatorId,
  );
  return {
    follows: all.filter((item) => !item.pending),
    receipts: all.filter((item) => item.pending),
  };
}

/**
 * The receipt to complete once the review goes on; none when it is followed
 * already. A launch whose answer was lost left one that names this review, which
 * is the proof it was waiting for. Otherwise one is made, and a store without
 * room refuses here, before anything is resumed. Status wakes skip a receipt, so
 * the pause being ended is not told again.
 */
async function reserveFollow(
  context: CommandContext,
  caller: CoordinatorCaller,
  review: ResumedReview,
): Promise<CoordinatorWorkflowAssociation | undefined> {
  const { follows, receipts } = await reviewFollows(context, caller, review);
  if (follows.length > 0) return undefined;
  if (receipts[0]) return receipts[0];
  const { association } = await context.storage.coordinators
    .reserveCoordinatorWorkflowAssociation({
      id: randomUUID(),
      ...caller,
      kind: "multi-review",
      resourceId: review.workflowId,
      ...(review.nodeId ? { nodeId: review.nodeId } : {}),
      requestId: resumeRequestId(review),
      createdAt: new Date().toISOString(),
    })
    .catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(`${reason} ${NOTHING_RESUMED}`);
    });
  return association;
}

/** Drops the receipt a refused resume made. One a launch left stays its launch's. */
async function releaseFollow(
  context: CommandContext,
  review: ResumedReview,
  receipt: CoordinatorWorkflowAssociation | undefined,
): Promise<void> {
  if (receipt?.requestId !== resumeRequestId(review)) return;
  await context.storage.coordinators
    .releasePendingCoordinatorWorkflowAssociation(receipt.id)
    .catch((error: unknown) => {
      log.warn("wake.follow-not-saved", { error: formatLogError(error) });
    });
}

/**
 * Status updates about the resumed review reach this coordinator's main
 * conversation as for a running one: its receipt becomes a follow, or a follow
 * that had ended is opened again. The review goes on by now, so a failed write is
 * answered (`false`) rather than thrown.
 */
async function followResumed(
  context: CommandContext,
  caller: CoordinatorCaller,
  review: ResumedReview,
  receipt: CoordinatorWorkflowAssociation | undefined,
): Promise<boolean> {
  const { coordinators } = context.storage;
  try {
    if (receipt) {
      await coordinators.completeCoordinatorWorkflowAssociation(receipt.id, review.workflowId);
    } else {
      const { follows } = await reviewFollows(context, caller, review);
      // Mail drops a notice it already sent, and an outcome can repeat: a new
      // episode makes the next one news.
      const episode = randomUUID();
      await coordinators.updateCoordinatorWorkflowAssociations(
        follows.map((follow) => ({
          associationId: follow.id,
          mutate: (association: CoordinatorWorkflowAssociation) => {
            if (!association.terminalNotifiedAt) return false;
            association.statusWakeEpisode = episode;
            delete association.terminalNotifiedAt;
            delete association.lastNotifiedRevision;
            delete association.statusNotice;
            return true;
          },
        })),
      );
    }
  } catch (error) {
    log.warn("wake.follow-not-saved", { error: formatLogError(error) });
    return false;
  }
  // What was last read of another machine still says paused. One more read of it
  // does not hold up the answer: the sweep repeats it.
  if (review.nodeId)
    void context.coordinators?.statusWakes
      .observeWorkflow("multi-review", review.workflowId, review.nodeId)
      .catch(() => undefined);
  return true;
}

/** The review goes on though its resume was cut off before the follow was saved: save it now. */
async function finishCutOffFollow(
  context: CommandContext,
  caller: CoordinatorCaller,
  review: ResumedReview,
): Promise<void> {
  const { follows, receipts } = await reviewFollows(context, caller, review);
  const receipt = receipts.find((item) => item.requestId === resumeRequestId(review));
  if (follows.length === 0 && receipt) await followResumed(context, caller, review, receipt);
}

type Resumed = Pick<MultiReviewWorkflow, "phase" | "error">;

/** Resume on this machine; `keepUserPause` is checked again under the review's lock. */
async function resumeHere(
  context: CommandContext,
  workflowId: string,
  step: MultiReviewStepKind,
  keepUserPause: boolean,
): Promise<Resumed> {
  if (!context.multiReviews) throw new Error("Multi Review supervisor is unavailable");
  return context.multiReviews.resumeStep(workflowId, step, keepUserPause);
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
    const review: ResumedReview = { workflowId, nodeId: remote?.nodeId };
    const workflow = normalizedWorkflow(
      remote
        ? await remote.call<unknown>("get_multi_review_workflow", { workflowId })
        : await context.storage.getMultiReviewWorkflow(workflowId),
    );
    if (!workflow || workflow.projectId !== (remote?.projectId ?? caller.projectId))
      throw new Error("Multi Review not found in this project");
    const environmentId = asNonBlankString(workflow.environmentId, "environmentId");
    await assertCoordinatorMayActOnEnvironment(context, caller, environmentId, remote);
    if (workflow.phase !== "paused") {
      await finishCutOffFollow(context, caller, review);
      throw new Error(multiReviewResumeRefusal(workflow));
    }
    const userPaused = multiReviewPausedByUser(workflow as unknown as MultiReviewWorkflow);
    if (userPaused) await assertUserAsked(context, caller, args.scope, input.userAsked === true);
    // The review's own machine checks the step again before it goes on.
    const step = asNonBlankString(workflow.pausedStep, "pausedStep") as MultiReviewStepKind;
    // One at a time per worker, as launches on another machine are, so a refused
    // call cannot drop the receipt of one still under way.
    return context.storage.withAgentMailWorkerAdmission(
      `review:${remote?.nodeId ?? "local"}:${environmentId}`,
      async () => {
        const receipt = await reserveFollow(context, caller, review);
        let resumed: Resumed;
        try {
          resumed = remote
            ? await remote.call<Resumed>(
                "resume_controller_multi_review",
                {
                  projectId: remote.projectId,
                  workflowId,
                  kind: step,
                  keepUserPause: !userPaused,
                },
                `resume_controller_multi_review:${workflowId}`,
              )
            : await resumeHere(context, workflowId, step, !userPaused);
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "outcome-unknown")) {
            await releaseFollow(context, review, receipt);
            throw error;
          }
          // It may go on there, so it is followed: that reads what became of it.
          const followed = await followResumed(context, caller, review, receipt);
          throw Object.assign(
            new Error(
              `${error.message} Read it with get_multi_review and the same nodeId. ${
                followed
                  ? "If it went on, its status updates reach you."
                  : "Following it failed, so no status update about it may arrive."
              }`,
            ),
            { code: "outcome-unknown" },
          );
        }
        // Work that could not be stopped keeps it paused, with the reason on the record.
        if (resumed.phase === "paused") {
          await releaseFollow(context, review, receipt);
          throw new Error(resumed.error ?? "The Multi Review is still paused; try again.");
        }
        return {
          workflowId,
          step,
          phase: resumed.phase,
          // Back at its report instead of going on: the reason, and what to do next.
          ...(resumed.error ? { error: resumed.error } : {}),
          ...(remote ? { nodeId: remote.nodeId } : {}),
          followed: await followResumed(context, caller, review, receipt),
        };
      },
    );
  });

  /**
   * The same resume on the machine that owns the review, for a command node's
   * coordinator. Node-link only (never a workspace grant). The command node has
   * checked its scope and who paused the review; `keepUserPause` has this machine
   * check the latter again under the review's lock. `resume_multi_review_step`
   * cannot: it is the user's own Resume, and an older machine would ignore the key.
   */
  register(resumeControllerMultiReviewCommand, async (args, context) => {
    const step = { workflowId: args.workflowId, kind: args.kind };
    if (!isMultiReviewStepControlInput(step))
      throw new Error("Invalid multi review step resume request");
    const workflow = normalizedWorkflow(
      await context.storage.getMultiReviewWorkflow(step.workflowId),
    );
    if (workflow?.projectId !== args.projectId)
      throw new Error("Multi Review not found in this project");
    const resumed = await resumeHere(context, step.workflowId, step.kind, args.keepUserPause);
    return {
      workflowId: step.workflowId,
      phase: resumed.phase,
      ...(resumed.error ? { error: resumed.error } : {}),
    };
  });
}

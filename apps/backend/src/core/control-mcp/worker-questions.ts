import { COORDINATOR_ASYNC_NEXT_STEP } from "@orkestrator/protocol/coordinator";
import type { McpServer } from "@modelcontextprotocol/server";
import { WORKER_PLAN_COMMENT_MAX_CHARS } from "@orkestrator/protocol/worker-plans";
import { WORKER_QUESTION_RELAY_LIMITS } from "@orkestrator/protocol/worker-question-relay";
import { Schema } from "effect";
import { describe, list, str, strictObject, toolInput } from "../tool-schema.js";
import { toolResult, type JsonRecord } from "./tool-support.js";

/**
 * `answer_worker_question`: how the main coordinator answers what a worker
 * waits on. Capability `environments`, so never a side agent.
 *
 * - A question (`worker-question-relay.ts`): it only proposes an answer. The
 *   user confirms, edits or declines it in Orkestrator, and only that approval
 *   answers the worker.
 * - A plan (`worker-plans.ts`): it accepts exactly the plan it read, or sends
 *   it back with a comment, at once. One tool for both, because every
 *   coordinator turn carries each tool's schema.
 */

export const WORKER_QUESTION_TOOL_CAPABILITIES: ReadonlyArray<readonly [string, string]> = [
  ["answer_worker_question", "environments"],
];

const limits = WORKER_QUESTION_RELAY_LIMITS;

export function registerWorkerQuestionTools(
  server: McpServer,
  call: (command: string, args: JsonRecord) => Promise<JsonRecord>,
): void {
  server.registerTool(
    "answer_worker_question",
    {
      title: "Answer a worker's question or plan",
      description:
        "Answer what a worker waits on, as get_tab_state shows it: pass answers or plan. " +
        "Question (kind question): give interactionId, answers and reason. You only propose: the user may change it, and approves or declines; you are woken with the outcome. Each answer has the questionId with chosen optionIds and/or freeText where allowed. " +
        "Plan (plan.state waiting): read plan.text first. accept starts the work at once, without widening what the worker may do; revise sends it back with your comment. Decide each plan yourself; only for work you started, never a plan the user asked for. " +
        "All other requests, such as commands, files, tools and secrets, are the user's to answer in the worker's tab.",
      inputSchema: toolInput(
        strictObject({
          requestId: describe(
            str({ trim: true, min: 1, max: 256 }),
            "Stable key; reuse it only to retry the same call.",
          ),
          environmentId: str({ trim: true, min: 1, max: 200 }),
          tabId: str({ trim: true, min: 1, max: 200 }),
          interactionId: Schema.optionalKey(str({ trim: true, min: 1, max: limits.idChars })),
          answers: Schema.optionalKey(
            list(
              strictObject({
                questionId: str({ min: 1, max: limits.idChars }),
                optionIds: Schema.optionalKey(
                  list(str({ min: 1, max: limits.idChars }), { max: limits.options }),
                ),
                freeText: Schema.optionalKey(str({ max: limits.freeTextChars })),
              }),
              { min: 1, max: limits.questions },
            ),
          ),
          reason: Schema.optionalKey(
            describe(str({ trim: true, min: 1, max: 500 }), "Why this answer, shown to the user."),
          ),
          plan: Schema.optionalKey(
            strictObject({
              planId: str({ min: 64, max: 64 }),
              decision: Schema.Literals(["accept", "revise"]),
              comment: Schema.optionalKey(
                describe(
                  str({ trim: true, min: 1, max: WORKER_PLAN_COMMENT_MAX_CHARS }),
                  "For revise: what to change.",
                ),
              ),
            }),
          ),
          nodeId: Schema.optionalKey(str({ trim: true, min: 1, max: 200 })),
        }),
      ),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ plan, interactionId, answers, reason, ...where }) => {
      if (plan) {
        if (interactionId || answers || reason)
          throw new Error("Pass either plan, or interactionId, answers and reason; not both.");
        const result = await call("answer_coordinator_worker_plan", { input: { ...where, plan } });
        return toolResult({
          ...result,
          ...(result.result === "accepted" || result.result === "returned"
            ? {
                nextStep:
                  // A pipeline step says nothing here: its pipeline's own notices wake.
                  result.wakeOwed === false
                    ? "The worker has your answer, but no wake could be arranged: nothing will tell you when it is done or has another plan. Schedule a check with create_schedule, or read the tab with get_tab_state and get_tab_transcript in a later turn."
                    : `${COORDINATOR_ASYNC_NEXT_STEP} You will be woken when the worker is done, or has another plan waiting.`,
              }
            : {}),
        });
      }
      if (!interactionId || !answers || !reason)
        throw new Error("A question needs interactionId, answers and reason; a plan needs plan.");
      return toolResult({
        ...(await call("request_coordinator_worker_answer", {
          input: { ...where, interactionId, answers, reason },
        })),
        delivery: "async",
        wake: "You will be woken by mail when the user approves, edits and approves, or declines, or when the question was gone by then. Nothing has been answered yet.",
        nextStep: COORDINATOR_ASYNC_NEXT_STEP,
      });
    },
  );
}

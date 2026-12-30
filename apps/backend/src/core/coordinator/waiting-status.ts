/**
 * A delegated worker tab waiting on a person, as a coordinator status: what
 * it is blocked on (from its pending interactions), its last message, and
 * what the coordinator may do about it. Pure; `status-wakes.ts`
 * decides when it is sent.
 */
import type { CoordinatorDelegation } from "@orkestrator/protocol/coordinator";
import { replaceTestListBlocks } from "@orkestrator/protocol/test-list-block";
import { hash } from "./status-support.js";
import type { CoordinatorStatus } from "./status-wakes.js";

const MAX_DETAIL_CHARS = 400;

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** One line, at most `limit` characters, never empty. */
export function boundedLine(value: string, limit = MAX_DETAIL_CHARS): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

/**
 * The text of the newest assistant message in a projection page, or undefined.
 *
 * Reads the shared native message shape (`role`, `content`, text `parts`)
 * without trusting it, since it comes from a provider transcript.
 */
export function lastAssistantText(messages: unknown): string | undefined {
  if (!Array.isArray(messages)) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!record(message) || message.role !== "assistant") continue;
    const parts = Array.isArray(message.parts)
      ? message.parts
          .filter(
            (part) => record(part) && part.type === "text" && typeof part.content === "string",
          )
          .map((part) => (part as { content: string }).content)
      : [];
    const content = (parts.length > 0 ? parts.join("\n") : text(message.content)) ?? "";
    // Read by a person or an agent: a handed-over test list is named, not quoted.
    if (content.trim()) return boundedLine(replaceTestListBlocks(content));
  }
  return undefined;
}

/** What a waiting worker is blocked on, read from its pending interactions. */
export type CoordinatorWaitingBlocker = "plan" | "approval" | "question" | "approval-and-question";

/** Why a worker waits, and the plan it waits on, if one of its requests is a plan. */
export interface CoordinatorWaiting {
  /** `plan` when nothing but a plan waits; otherwise what waits beside any plan. */
  blocker: CoordinatorWaitingBlocker;
  /**
   * The request id of a plan nobody has answered yet. The coordinator can answer
   * it whatever else waits, and each new one has its own countdown and notice.
   */
  planId?: string;
}

const APPROVAL_INTERACTION_KINDS: ReadonlySet<string> = new Set([
  "command-approval",
  "file-approval",
  "permission",
]);
const QUESTION_INTERACTION_KINDS: ReadonlySet<string> = new Set([
  "question",
  "mcp-form",
  "mcp-url",
  "elicitation",
  "terminal-selection",
]);

/**
 * Whether a worker's open interactions are a plan, approvals, questions or a
 * mix. A plan beside other requests is named by its id: accepting it alone does
 * not get the worker going, but it expires like any other plan.
 *
 * Only requests the turn is actually waiting on count: a non-blocking request
 * does not hold the session at `waiting`, so it cannot be why it is. Undefined
 * when nothing blocking is open (the activity state then says only "waiting").
 */
export function waitingBlocker(interactions: unknown): CoordinatorWaiting | undefined {
  if (!Array.isArray(interactions)) return undefined;
  let plan = false;
  let planId: string | undefined;
  let approval = false;
  let question = false;
  for (const interaction of interactions) {
    if (!record(interaction) || interaction.blocking === false) continue;
    if (interaction.state !== "pending" && interaction.state !== "answering") continue;
    if (typeof interaction.kind !== "string") continue;
    if (interaction.kind === "plan-approval") {
      plan = true;
      if (interaction.state === "pending") planId ??= text(interaction.id);
    } else if (APPROVAL_INTERACTION_KINDS.has(interaction.kind)) approval = true;
    else if (QUESTION_INTERACTION_KINDS.has(interaction.kind)) question = true;
  }
  const blocker =
    approval && question
      ? "approval-and-question"
      : approval
        ? "approval"
        : question
          ? "question"
          : plan
            ? "plan"
            : undefined;
  return blocker && { blocker, ...(planId ? { planId } : {}) };
}

/**
 * What the coordinator may do about a waiting question: propose an answer the
 * user confirms (`answer_worker_question`). It never answers on its own, and
 * approvals stay with the person in the worker's tab. A plan is the exception
 * ({@link PLAN_WAITING_HINT}).
 */
const WAITING_RELAY_HINTS: Partial<Record<CoordinatorWaitingBlocker | "unknown", string>> = {
  question:
    "It may propose an answer with answer_worker_question (the interaction id is in get_tab_state's state.interactions); the user confirms, edits or declines it in Orkestrator, and only their approval answers the worker.",
  "approval-and-question":
    "Approvals stay with the person in the worker's tab. For the question it may propose an answer with answer_worker_question (the interaction id is in get_tab_state's state.interactions); only the user's approval in Orkestrator answers it.",
  unknown:
    "If get_tab_state shows a pending question, it may propose an answer with answer_worker_question, which the user confirms in Orkestrator before anything is sent; approvals stay in the worker's tab.",
};

/** How a coordinator reads a waiting plan and answers it. The plan itself is never quoted. */
export const PLAN_WAITING_HINT =
  "Read it in get_tab_state's plan, decide whether it does what was asked, then accept it or send it back with a comment through answer_worker_question (plan). Accepting starts the work at once. If the user is planning in that tab, it stays theirs.";

const WAITING_HEADLINES: Record<CoordinatorWaitingBlocker | "unknown", string> = {
  plan: "has a plan waiting to be accepted",
  approval: "is waiting for an approval",
  question: "is waiting for an answer to a question",
  "approval-and-question": "is waiting for an approval and an answer to a question",
  unknown: "is waiting for input or an approval",
};

/** A delegated tab that has been waiting long enough to tell its coordinator. */
export function waitingStatus(
  delegation: Pick<CoordinatorDelegation, "waiting">,
  environmentId: string,
  tabId: string,
  excerpt?: string,
  waiting?: CoordinatorWaiting,
): CoordinatorStatus | null {
  const since = delegation.waiting?.since;
  if (!since) return null;
  const blocker = waiting?.blocker;
  const planId = waiting?.planId;
  const planToo = planId !== undefined && blocker !== "plan";
  return {
    // One notice per episode, and one more for each further plan it waits on.
    key: `waiting:${since}${planId ? `:plan:${hash(planId)}` : ""}`,
    state: "waiting",
    tone: "attention",
    terminal: false,
    headline: `${planToo ? `${WAITING_HEADLINES.plan} and ` : ""}${WAITING_HEADLINES[blocker ?? "unknown"]}`,
    details:
      blocker === "plan"
        ? [`Waiting since ${since}.`, PLAN_WAITING_HINT]
        : [
            ...(planToo ? [PLAN_WAITING_HINT] : []),
            `Waiting since ${since}. A person has to answer ${planToo ? "the other request" : "it"}${blocker === "question" ? "" : " in the worker's tab"}; the coordinator cannot ${blocker === "approval-and-question" ? "approve or answer" : blocker === "question" ? "answer" : "approve"} on its behalf.`,
            ...(WAITING_RELAY_HINTS[blocker ?? "unknown"]
              ? [WAITING_RELAY_HINTS[blocker ?? "unknown"]!]
              : []),
            // A plan's own words are read framed as data, never quoted here.
            ...(excerpt && !planToo ? [`Last message: ${boundedLine(excerpt)}`] : []),
          ],
    tools: [
      `get_tab_state { "environmentId": "${environmentId}", "tabId": "${tabId}" }`,
      `get_tab_transcript { "environmentId": "${environmentId}", "tabId": "${tabId}" }`,
    ],
    mode: "settled",
  };
}

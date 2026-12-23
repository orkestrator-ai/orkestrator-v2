import { attachmentsReferencedByPath } from "@orkestrator/protocol/initial-prompt-attachments";
import {
  nativeAsyncQuestionItemId,
  type NativeAgentSessionActionOutcome,
  type NativeAgentSteerDelivery,
} from "@orkestrator/protocol/native-agent";
import { webAnnotationQueueOrigin } from "@orkestrator/protocol/web-annotations";

/**
 * Steering carries text only, so a message's attachments can be steered only
 * when its text names every one of them by workspace path, in the marked block
 * the composer appends when it sends attachments. The agent then opens each
 * file from that path. True for a message with no attachments.
 */
export function attachmentsSteerByPath(text: string, attachments: unknown): boolean {
  if (attachments === undefined) return true;
  return Array.isArray(attachments) && attachmentsReferencedByPath(text, attachments);
}

/**
 * Whether a queued item may be steered into the running turn: the same rule
 * the backend applies when it reserves the item for a steer.
 *
 * A queued command must be revalidated as a command, not typed into the turn.
 * An annotation request is a frozen brief with its own lifecycle, and a
 * question answer has its own delivery path, so neither steers. Attachments
 * steer only when they are referenced by path ({@link attachmentsSteerByPath}).
 * An automated Build request (`preventPlanMode`, a queued Resolve) keeps its
 * own guarded turn: the backend lets it steer only into a turn that already
 * carries the guard, which the queue cannot see, so it is never offered here.
 */
export function queuedPromptSteerable(message: { id: string; text?: unknown }): boolean {
  const queued = message as Record<string, unknown> & { id: string };
  return (
    webAnnotationQueueOrigin(message) === null &&
    attachmentsSteerByPath(
      typeof queued.text === "string" ? queued.text : "",
      queued.attachments,
    ) &&
    queued.command === undefined &&
    queued.preventPlanMode !== true &&
    !nativeAsyncQuestionItemId(message.id) &&
    !(typeof queued.requestId === "string" && nativeAsyncQuestionItemId(queued.requestId))
  );
}

/**
 * Auto-steer (Settings → General) sends a message typed while a turn is running
 * into that turn instead of leaving it queued for the next one.
 *
 * The message is always queued first and then steered from the queue, the same
 * path as the queue's own Steer button. The backend owns that transfer, so a
 * steer that is refused, or that loses the race with the end of the turn,
 * leaves the message in the queue rather than losing or duplicating it.
 */
export function shouldAutoSteer(input: {
  /** The user's Auto-steer setting. */
  enabled: boolean;
  /** A turn is running, nothing is parked, and the provider reports `actions.steer`. */
  steerAvailable: boolean;
  /** A slash or `$` command: it must be revalidated as a command at dequeue. */
  command: boolean;
  /** Launch and review prompts are sent by the app, not typed by the user. */
  preparedPrompt: boolean;
  /** The text that is queued, path-reference block included. */
  text: string;
  /** Steering carries text only: these steer only when `text` names each by path. */
  attachments: readonly unknown[];
  /** A pending handoff's history belongs at the start of a turn, not inside one. */
  pendingHandoff: boolean;
}): boolean {
  return (
    input.enabled &&
    input.steerAvailable &&
    !input.command &&
    !input.preparedPrompt &&
    attachmentsSteerByPath(input.text, input.attachments) &&
    !input.pendingHandoff
  );
}

/**
 * Current queue blockers and historical steer refusals, shown on the row.
 * Recovery remains visible even after a turn ends; otherwise an idle or
 * steerable row without a refusal needs no note.
 *
 * A refusal is historical context, not a claim that another steer cannot run.
 * Current recovery, provider and item requirements take priority over that history.
 */
export function queuedSteerNote(input: {
  /** A turn is running: the queue's rows would otherwise be steerable. */
  running: boolean;
  /** The provider reports `actions.steer` for this session. */
  providerSteers: boolean;
  /** A dispatch or steer is parked awaiting recovery. */
  parked: boolean;
  /** The row passes the per-item checks ({@link queuedPromptSteerable}). */
  steerable: boolean;
  attachmentCount: number;
  /** Every attachment is named by workspace path in the row's text. */
  attachmentsReferencedByPath: boolean;
  command: boolean;
  /** An automated Build request (a queued Resolve) that keeps its own turn. */
  automatedBuild?: boolean;
  /** What happened when this row was last steered, if it was refused. */
  refusal?: string;
  label: string;
}): string | undefined {
  if (input.parked) {
    return "Waiting for the earlier message to be resolved. If prompted, use the recovery controls to retry or discard it.";
  }
  if (!input.running) return undefined;
  if (!input.providerSteers) {
    return `${input.label} cannot be steered here, so this is sent when the turn ends.`;
  }
  if (input.steerable) {
    if (input.refusal) return input.refusal;
    if (input.attachmentCount > 0 && input.attachmentsReferencedByPath) {
      return input.attachmentCount === 1
        ? "Steering sends the attachment as a workspace file path."
        : "Steering sends the attachments as workspace file paths.";
    }
    return undefined;
  }
  if (input.attachmentCount > 0 && !input.attachmentsReferencedByPath) {
    return "Steering carries text only, so this is sent with its attachments when the turn ends.";
  }
  if (input.command) return "Commands run as their own turn, so this runs when the turn ends.";
  if (input.automatedBuild) {
    return "This automated request runs as its own Build turn, so it starts when the turn ends.";
  }
  return undefined;
}

/**
 * The row note for a steer that left the message queued, or `undefined` when
 * the message was delivered or is owned by the recovery card. Pairs with
 * {@link autoSteerNotice}: the toast reports the moment, the row keeps the
 * reason for as long as the message waits.
 */
export function steerRefusalNote(
  outcome: NativeAgentSessionActionOutcome | null,
  label: string,
): string | undefined {
  if (outcome === null) return undefined;
  switch (outcome.outcome) {
    case "applied":
    case "unknown":
      return undefined;
    case "rejected":
      return `${queuedSteerRejectionReason(outcome.reason)} This message remains queued.`;
    case "mismatch":
      return "The last steer attempt missed the active turn. This message remains queued.";
    default:
      return `${label} finished the turn before the last steer attempt. This message remains queued.`;
  }
}

/** Queue guidance must never reuse direct-send instructions to resend. */
function queuedSteerRejectionReason(
  reason: Extract<NativeAgentSessionActionOutcome, { outcome: "rejected" }>["reason"],
): string {
  switch (reason) {
    case "steer-capacity-exceeded":
      return "The last steer attempt was refused because steering was full at the time.";
    case "steer-history-unavailable":
      return "The last steer attempt was refused because steering history is unavailable.";
    case "steer-not-recorded":
      return "The last steer attempt could not be recorded.";
  }
}

export type AutoSteerNotice = { tone: "success" | "info"; message: string } | null;

/**
 * How to report a steer the agent accepted. One that waits for the current
 * step (`reading`) has not been read yet, so its message must not say it was.
 * Nor may an "Interrupt and send" claim the step was stopped unless the
 * provider confirmed it (`interrupted`): the message then waits like any other.
 */
export function deliveredSteerMessage(
  outcome: { reading?: "waiting"; interrupted?: true },
  label: string,
  delivered: string,
): string {
  if (outcome.interrupted) return `Interrupted ${label}. It reads your message next.`;
  return outcome.reading === "waiting"
    ? `${label} will read your message after its current step`
    : delivered;
}

/** On a message withdrawn for another one: it is queued again once that one is read. */
export const RETURNING_TO_QUEUE_NOTE = "Goes back to the queue";

/**
 * What to tell the user after "Interrupt and send" on a message that was
 * already waiting. `problem` belongs on the message's own row, which is still
 * there: nothing was confirmed to have stopped, and nothing was sent again.
 * `null` means it no longer waited when the backend looked.
 */
export function waitingInterruptNotice(
  outcome: NativeAgentSessionActionOutcome | null,
  label: string,
): NonNullable<AutoSteerNotice> | { problem: string } {
  switch (outcome?.outcome) {
    case undefined:
      return {
        tone: "info",
        message: "That message was no longer waiting, so nothing was interrupted.",
      };
    case "applied":
      if (outcome.interrupted) {
        return { tone: "success", message: deliveredSteerMessage(outcome, label, "") };
      }
      return outcome.reading === "waiting"
        ? {
            problem: `${label} did not confirm that it stopped. This message is still waiting for its current step.`,
          }
        : {
            tone: "info",
            message: `${label} had just read your message, so nothing was interrupted.`,
          };
    case "idle":
      return {
        tone: "info",
        message: `${label} did not read this message, so it goes back to the queue.`,
      };
    case "mismatch":
      return {
        problem: "The turn this message was sent to is not running, so nothing was interrupted.",
      };
    default:
      return { problem: unconfirmedWaitingInterrupt() };
  }
}

/** The answer was lost: the row stays, and the backend follows what became of it. */
export function unconfirmedWaitingInterrupt(reason?: string): string {
  return `The interrupt could not be confirmed${reason ? ` (${reason})` : ""}. This message was not sent again.`;
}

/**
 * What to tell the user after auto-steering a just-queued message. `null`
 * outcome means the message had already left the queue (the turn ended and the
 * queue sent it as the next one). An `unknown` outcome is owned by the
 * recovery card under the transcript, so it gets no toast of its own.
 */
export function autoSteerNotice(
  outcome: NativeAgentSessionActionOutcome | null,
  label: string,
): AutoSteerNotice {
  if (outcome === null) {
    return {
      tone: "info",
      message: `${label} finished the turn first, so your message was sent as the next turn.`,
    };
  }
  switch (outcome.outcome) {
    case "applied":
      return {
        tone: "success",
        message: deliveredSteerMessage(outcome, label, `Steered the active ${label} turn`),
      };
    case "unknown":
      return null;
    case "rejected":
      return {
        tone: "info",
        message: `${queuedSteerRejectionReason(outcome.reason)} Your message remains queued.`,
      };
    case "mismatch":
      return {
        tone: "info",
        message:
          "The turn moved on before the steering text was delivered. Your message was queued instead.",
      };
    default:
      return {
        tone: "info",
        message: `${label} finished the turn before it could be steered, so your message is queued.`,
      };
  }
}

/**
 * What to tell the user after a direct steer (the composer's `/steer`, the
 * Agent Info steer box) was delivered. A steer that missed its turn is not an
 * error: the backend sent it as a new turn, or queued it behind the turn that
 * is running now (`deliveredAs`), so the draft is not given back to resend.
 * `target` names the turn in the plain case ("the active Codex turn").
 */
export function directSteerNotice(
  outcome: {
    deliveredAs?: NativeAgentSteerDelivery;
    reading?: "waiting";
    interrupted?: true;
  },
  label: string,
  target = `the active ${label} turn`,
): NonNullable<AutoSteerNotice> {
  switch (outcome.deliveredAs) {
    case "new-turn":
      return {
        tone: "info",
        message: `${label} finished the turn first, so your message was sent as a new turn.`,
      };
    case "queued":
      return {
        tone: "info",
        message: "Your message missed the active turn, so it was queued as the next turn.",
      };
    default:
      return {
        tone: "success",
        message: deliveredSteerMessage(outcome, label, `Sent to ${target}`),
      };
  }
}

/**
 * What a Retry of a parked steer did, when it did more than resend it into its
 * own turn: a steer that never arrived (Stop withdrew it, or its turn ended
 * first) goes out as a new turn or waits in the queue under a new id.
 */
export function recoveredSteerNotice(
  outcome: { deliveredAs?: NativeAgentSteerDelivery },
  label: string,
): AutoSteerNotice {
  switch (outcome.deliveredAs) {
    case "new-turn":
      return {
        tone: "info",
        message: `The steering instruction never reached its turn, so ${label} received it as a new turn.`,
      };
    case "queued":
      return {
        tone: "info",
        message:
          "The steering instruction never reached its turn, so it was queued as the next turn.",
      };
    default:
      return null;
  }
}

/** Keep the most recent 32 refusals; a confirmed transfer clears its old note. */
export function updateSteerRefusals(
  current: ReadonlyMap<string, string>,
  messageId: string,
  note: string | undefined,
): ReadonlyMap<string, string> {
  if (!note && !current.has(messageId)) return current;
  const next = new Map(current);
  next.delete(messageId);
  if (note) next.set(messageId, note);
  while (next.size > 32) next.delete(next.keys().next().value!);
  return next;
}

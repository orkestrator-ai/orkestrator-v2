/**
 * Placing a message sent into a running turn (a steer) in the live transcript.
 *
 * app-server streams the message as a `userMessage` item when the model picks
 * it up, between the last item of the response before it and the first item of
 * the reply (`user.message`). That position is exact, and it is the one a
 * reload rebuilds from the rollout. But it can arrive long after `turn/steer`
 * is accepted, or never on a version that does not stream it, and the user
 * must see the message at once. So a row placed first stands on what thread
 * history says, and moves once if the live stream then names another place.
 */
import type { SteerOrdering, ThreadRuntimeState } from "./app-server-runtime-base.js";
import type { CodexRuntimeContext } from "./app-server-runtime-context.js";
import { openAssistantRow, openRowForNextItem } from "./app-server-runtime-rows.js";
import type { EngineEvent } from "./engine/types.js";
import type { NormalizedMessage } from "./messages/types.js";
import type { ThreadContext } from "./sessions/thread-registry.js";
import type { TurnAccumulator, TurnSteer } from "./sessions/turn-accumulator.js";

/**
 * The live stream named a steer's place: everything the turn holds so far is
 * above it and the reply goes below. Creates its row there, or moves the one
 * shown already. Returns false for a message this turn did not send as a
 * steer (its own prompt, another client's) or has positioned already.
 *
 * Runs on the notification path, so nothing here awaits.
 */
export function positionSteer(
  ctx: CodexRuntimeContext,
  context: ThreadContext,
  state: ThreadRuntimeState,
  turn: TurnAccumulator,
  event: Extract<EngineEvent, { kind: "user.message" }>,
): boolean {
  const [steer, ...later] = turn.steersFrom(event.clientId);
  if (!steer || steer.positioned) return false;
  steer.positioned = true;
  if (turn.itemOrder.length > turn.assistantSegment().startIndex) {
    openRowForNextItem(context, state, turn, event, ctx.now());
  }
  turn.steerReached();
  // A message sent after this one cannot have been picked up before it, so it
  // comes along rather than being left above.
  const shownLater = later.filter((other) => other.message && !other.positioned);
  putAbove(ctx, context, turn, [steer, ...shownLater], turn.assistantMessageId);
  return true;
}

/**
 * Gives an accepted steer its row when the live stream has not placed it yet,
 * from what thread history knows (`TurnAccumulator.placeSteer`).
 *
 * Synchronous, so no item can land between choosing the place and opening the
 * row below it. The caller publishes the rows around it.
 */
export function placeSteer(
  ctx: CodexRuntimeContext,
  context: ThreadContext,
  state: ThreadRuntimeState,
  turn: TurnAccumulator,
  steer: TurnSteer,
  ordering: SteerOrdering & { requestedAt: string },
): void {
  if (steer.message) return;
  // Accepted after a message sent later: that one's row marks the place.
  const later = turn.steersFrom(steer.requestId).find((other) => other.message);
  if (later) {
    putAbove(ctx, context, turn, [steer], later.message!.id);
    return;
  }
  const placement = turn.placeSteer(ordering);
  if (placement.kind === "before") {
    putAbove(ctx, context, turn, [steer], placement.assistantMessageId);
    return;
  }
  const row = openAssistantRow(context, state, turn, {
    boundary: turn.freezeAssistantSegment(placement.boundary, ordering.requestedAt),
    startedAt: ordering.requestedAt,
    createdAt: new Date(ctx.now()).toISOString(),
    keepsRenderedItems: false,
  });
  putAbove(ctx, context, turn, [steer], row.id);
}

/**
 * Puts the user rows of `steers`, in order, directly above the row `belowId`,
 * creating those not shown yet. Does nothing when they stand there already.
 *
 * Readers re-read the transcript window by revision, and the rows involved are
 * those of the running turn, at its tail.
 */
function putAbove(
  ctx: CodexRuntimeContext,
  context: ThreadContext,
  turn: TurnAccumulator,
  steers: readonly TurnSteer[],
  belowId: string,
): void {
  const messages = context.messages;
  // From the end, where the running turn's rows are.
  const indexOf = (id: string) => {
    let index = messages.length - 1;
    while (index >= 0 && messages[index]!.id !== id) index -= 1;
    return index;
  };
  const start = indexOf(belowId) - steers.length;
  if (steers.every((steer, offset) => steer.message && messages[start + offset] === steer.message))
    return;

  const rows: NormalizedMessage[] = [];
  const moved: NormalizedMessage[] = [];
  for (const steer of steers) {
    if (steer.message) {
      const held = messages.lastIndexOf(steer.message);
      if (held >= 0) messages.splice(held, 1);
      steer.message.revision = (steer.message.revision ?? 0) + 1;
      moved.push(steer.message);
    } else {
      steer.message = ctx.callbacks.appendUserMessage(context, steer.input, []);
      steer.message.turnId = turn.turnId;
      messages.pop();
    }
    rows.push(steer.message);
  }
  const below = indexOf(belowId);
  if (below >= 0) {
    // Local command rows merge by timestamp. Match the row below, so their
    // stable sort keeps the message directly above it.
    for (const row of rows) row.createdAt = messages[below]!.createdAt;
  }
  messages.splice(below < 0 ? messages.length : below, 0, ...rows);
  // Settles the coordinator questions now above each row, and only those.
  for (const steer of steers) {
    ctx.registry.noteCoordinatorPrompt(context, steer.message!, steer.requestId);
  }
  ctx.callbacks.bumpMessageRevision(context, moved);
  for (const message of rows) {
    for (const sessionId of context.bridgeSessionIds) {
      ctx.options.emit({ type: "message.updated", sessionId, data: { message } });
    }
  }
}

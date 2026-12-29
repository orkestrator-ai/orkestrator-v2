import { replayedInterruptionPart } from "../messages/turn-failure.js";
import type { NormalizedMessage, NormalizedPart } from "../messages/types.js";
import type { TurnStopCause } from "../sessions/turn-stops.js";

/**
 * The interruption rows of one replay: the rollout's `turn_aborted` records,
 * corrected by what the bridge recorded about who stopped each turn
 * (`sessions/turn-stops.ts`).
 */
export class ReplayTurnStops {
  /** Recorded stops whose turn the rollout has not ended yet. */
  private readonly unwritten: Map<string, TurnStopCause>;

  constructor(private readonly recorded: ReadonlyMap<string, TurnStopCause>) {
    this.unwritten = new Map(recorded);
  }

  /** The row for a turn's `turn_aborted`, or none when nobody stopped the turn. */
  aborted(turnId: string | undefined, reason: unknown): NormalizedPart | undefined {
    this.ended(turnId);
    return replayedInterruptionPart(reason, turnId ? this.recorded.get(turnId) : undefined);
  }

  /** The rollout ended this turn itself, so a stop asked for too late adds no row. */
  ended(turnId: string | undefined): void {
    if (turnId) this.unwritten.delete(turnId);
  }

  /**
   * Codex can die between a stop and its `turn_aborted` record. The turn was
   * stopped all the same, so its row comes from the bridge's record. Call once
   * the replay is over and no part index is held any more.
   */
  addUnwritten(messages: NormalizedMessage[], rowId: (turnId: string) => string): void {
    for (const [turnId, cause] of this.unwritten) {
      const row = replayedInterruptionPart("interrupted", cause);
      let index = messages.length - 1;
      while (index >= 0 && messages[index]!.turnId !== turnId) index -= 1;
      if (!row || index < 0) continue;
      const last = messages[index]!;
      if (last.role === "assistant") {
        last.parts.push(row);
        continue;
      }
      messages.splice(index + 1, 0, {
        id: rowId(turnId),
        role: "assistant",
        content: "",
        parts: [row],
        createdAt: last.createdAt,
        turnId,
      });
    }
  }
}

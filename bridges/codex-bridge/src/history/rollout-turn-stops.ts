import { replayedInterruptionPart } from "../messages/turn-failure.js";
import type { NormalizedMessage, NormalizedPart } from "../messages/types.js";
import type { TurnStop } from "../sessions/turn-stops.js";

/**
 * The interruption rows of one replay: the rollout's `turn_aborted` records,
 * corrected by what the bridge recorded about who stopped each turn
 * (`sessions/turn-stops.ts`).
 */
export class ReplayTurnStops {
  /** Recorded stops whose turn the rollout has not ended yet. */
  private readonly unwritten: Map<string, TurnStop>;

  constructor(private readonly recorded: ReadonlyMap<string, TurnStop>) {
    this.unwritten = new Map(recorded);
  }

  /** The row for a turn's `turn_aborted`, or none when nobody stopped the turn. */
  aborted(turnId: string | undefined, reason: unknown): NormalizedPart | undefined {
    return replayedInterruptionPart(reason, this.ended(turnId)?.by);
  }

  /**
   * The rollout finished this turn itself, so a stop asked for too late adds no
   * row. One refused for capacity is the exception: the bridge keeps it going,
   * so a stop during the wait for its retry is how it really ended, and the row
   * returned takes the place of the refusal.
   */
  completed(turnId: string | undefined, failed: boolean): NormalizedPart | undefined {
    const stop = this.ended(turnId);
    return failed && stop?.settled ? replayedInterruptionPart("interrupted", stop.by) : undefined;
  }

  private ended(turnId: string | undefined): TurnStop | undefined {
    if (!turnId) return undefined;
    this.unwritten.delete(turnId);
    return this.recorded.get(turnId);
  }

  /**
   * Codex can die between a stop and its `turn_aborted` record. The turn was
   * stopped all the same, so its row comes from the bridge's record. Call once
   * the replay is over and no part index is held any more.
   */
  addUnwritten(messages: NormalizedMessage[], rowId: (turnId: string) => string): void {
    for (const [turnId, stop] of this.unwritten) {
      const row = replayedInterruptionPart("interrupted", stop.by);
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

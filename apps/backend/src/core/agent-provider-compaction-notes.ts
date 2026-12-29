import type { CompactionNotes, CompactionNotesGiven } from "@orkestrator/protocol/compaction-notes";

/** The project notes a provider adds by itself after a compaction (`native-agent/compaction-notes.ts`). */
export interface ProviderCompactionNotes {
  /**
   * Hold the project notes this session is given after its next compaction,
   * replacing what it held; `null` holds nothing. Changes nothing the agent
   * sees and never starts or touches a turn. A provider with no way to add
   * them during a turn omits it, or resolves without effect (an older bridge).
   */
  holdCompactionNotes?(sessionId: string, notes: CompactionNotes | null): Promise<void>;
  /** The notes added after the session's latest compaction; undefined: none, or unknown. */
  compactionNotesGiven?(sessionId: string): Promise<CompactionNotesGiven | undefined>;
}

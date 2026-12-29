/**
 * The project notes this bridge gives a session again after a compaction
 * (`@orkestrator/protocol/compaction-notes`).
 *
 * Claude Code runs a `SessionStart` hook with `source: "compact"` once the
 * summary is ready and puts the hook's `additionalContext` into the compacted
 * context, so the next request of a running turn already holds it, no turn is
 * started and no frame shows it. Observed on Claude Code 2.1.354, for an
 * automatic compaction in a turn and for `/compact`.
 *
 * One hook adds at most 10,000 characters whole, so longer notes come in parts.
 *
 * `PreCompact` clears what a cut-off compaction left. The `SessionStart` hooks
 * run before the `compact_boundary` frame that moves the context generation,
 * so what was given is recorded at the frame.
 */
import type { HookCallback, HookInput, HookJSONOutput } from "@anthropic-ai/claude-agent-sdk";
import {
  CLAUDE_HOOK_LIMITS,
  claudeHookParts,
  CompactionNotesHolder,
} from "@orkestrator/protocol/compaction-notes";
import {
  contextGenerationToken,
  type ContextGeneration,
} from "@orkestrator/protocol/context-generation";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("bridge.claude");

export const compactionNotes = new CompactionNotesHolder();

/** A session's part of this: what its latest compaction is being given. */
export interface CompactionNotesSession {
  id: string;
  compactionNotesAdded?: CompactionNotesAdded;
}

export interface CompactionNotesAdded {
  revision: number;
  parts: string[];
}

/** One part of the notes for a compacted main agent, else nothing. */
function compactionNotesHookOutput(
  session: CompactionNotesSession,
  input: HookInput,
  part: number,
): HookJSONOutput {
  if (
    input.hook_event_name !== "SessionStart" ||
    input.source !== "compact" ||
    // A sub-agent's own context; the notes are the main agent's.
    input.agent_id !== undefined
  ) {
    return {};
  }
  // Decided by whichever hook of this compaction runs first, so all of them
  // give parts of one text.
  if (!session.compactionNotesAdded) {
    const notes = compactionNotes.heldFor(session.id);
    const parts = notes && claudeHookParts(notes);
    if (!parts) return {};
    session.compactionNotesAdded = { revision: notes.revision, parts };
  }
  const additionalContext = session.compactionNotesAdded.parts[part];
  return additionalContext
    ? { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }
    : {};
}

/** The `SessionStart` hooks of one query: one for each part the notes may come in. */
export function compactionNotesHooks(session: CompactionNotesSession): HookCallback[] {
  return Array.from(
    { length: CLAUDE_HOOK_LIMITS.maxParts },
    (_, part) => async (input) => compactionNotesHookOutput(session, input, part),
  );
}

/**
 * A `PreCompact` hook: a compaction begins. One that was cut off after its
 * hooks ran and before its boundary frame left its text here, which may not be
 * the current one any more.
 */
export function compactionNotesStartHook(session: CompactionNotesSession): HookCallback {
  return async (input) => {
    if (input.hook_event_name === "PreCompact" && input.agent_id === undefined) {
      session.compactionNotesAdded = undefined;
    }
    return {};
  };
}

/** The compaction is complete and `generation` names the context it left. */
export function noteCompactionBoundary(
  session: CompactionNotesSession,
  generation: ContextGeneration,
): void {
  const revision = session.compactionNotesAdded?.revision;
  session.compactionNotesAdded = undefined;
  if (revision === undefined) return;
  compactionNotes.recordGiven(session.id, {
    revision,
    contextGeneration: contextGenerationToken(generation),
  });
  log.debug("project-notes.given-after-compaction", { revision });
}

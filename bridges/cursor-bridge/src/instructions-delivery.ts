/**
 * Which SDK agent already holds Orkestrator's general instructions
 * (network-bytes 3009).
 *
 * Cursor's SDK has no way to add to its system prompt, so the instructions
 * travel in a system-instructions frame on a prompt (`cursorPromptText`).
 * They need to reach each agent once: a second prompt to the same agent, with
 * nothing in between that could have dropped them, carries none.
 *
 * The marker names the agent and a digest of the text it was sent, and is
 * persisted with the settled session. A restart that resumes the same agent
 * can reuse that evidence. Turn preflight omits it from disk before the SDK
 * can compact context. It is cleared whenever the bridge sees the agent's context
 * rewritten (rewind, its own `/compact` or a top-level `summary` update from Cursor's
 * automatic compaction), and an agent other than the one named (a failed
 * resume falls back to a new one) never matches it. Set only after `send`
 * accepted a run whose text carried the frame, and only if nothing dropped the
 * context while that send was in flight.
 */
import { createHash } from "node:crypto";
import {
  newContextGeneration,
  noteContextRewritten,
} from "@orkestrator/protocol/context-generation";
import type { SessionState } from "./state.js";

/** Persisted bound on the marker's agent id, as for `agentId` itself. */
export const MAX_INSTRUCTIONS_AGENT_ID_LENGTH = 1_024;

export interface InstructionsDelivery {
  agentId: string;
  digest: string;
}

export function instructionsDigest(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** Whether `agentId` already holds exactly `text`. */
export function instructionsDelivered(
  state: Pick<SessionState, "generalInstructions">,
  agentId: string | undefined,
  text: string,
): boolean {
  const marker = state.generalInstructions;
  return (
    agentId !== undefined &&
    marker !== undefined &&
    marker.agentId === agentId &&
    marker.digest === instructionsDigest(text)
  );
}

/**
 * The model's context was rewritten: every instruction sent so far may be
 * gone. Synchronous, so the translator can call it from the SDK's callback.
 */
export function noteAgentContextDropped(
  state: Pick<
    SessionState,
    "generalInstructions" | "repositoryInstructionsAgentId" | "contextDrops" | "contextGeneration"
  >,
): void {
  state.generalInstructions = undefined;
  state.repositoryInstructionsAgentId = undefined;
  state.contextDrops = (state.contextDrops ?? 0) + 1;
  noteContextRewritten((state.contextGeneration ??= newContextGeneration()));
}

/** Read a persisted marker leniently: anything malformed is no marker. */
export function readInstructionsDelivery(value: unknown): InstructionsDelivery | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { agentId, digest } = value as Record<string, unknown>;
  if (
    typeof agentId !== "string" ||
    agentId.length === 0 ||
    agentId.length > MAX_INSTRUCTIONS_AGENT_ID_LENGTH ||
    typeof digest !== "string" ||
    !/^[0-9a-f]{32}$/.test(digest)
  ) {
    return undefined;
  }
  return { agentId, digest };
}

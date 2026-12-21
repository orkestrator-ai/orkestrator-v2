import { boundedWaitOrThrow } from "@orkestrator/protocol/node/bounded-wait";
import { stripSystemInstructions } from "@orkestrator/protocol/review-evidence-frames";
import {
  CATALOG_TIMEOUT_MS,
  MAX_MESSAGE_TEXT_BYTES,
  MAX_TRANSCRIPT_BYTES,
  workingDirectory,
} from "./config.js";
import { cursorAgentApi } from "./cursor-runs.js";
import { cursorLocalAgentStore } from "./sdk-runtime.js";
import { isObject, nonBlank } from "./state.js";

// Run.conversation() reconstructs steps from the event stream. For local
// agents 1.6.1 can omit the original prompt there, but Agent.messages.list
// reads the full checkpoint. Its UUID is a position, not a run identifier.
// Match the checkpoint timestamp only within one unambiguous run interval.
export async function checkpointPrompts(agentId: string): Promise<Map<string, string>> {
  return boundedWaitOrThrow(
    readPrompts(agentId),
    CATALOG_TIMEOUT_MS,
    () => new Error("Cursor checkpoint read timed out"),
  );
}

async function readPrompts(agentId: string) {
  const store = cursorLocalAgentStore;
  const prompts = new Map<string, string>();
  const limit = 2000;
  const page = await store.runs.list({ filter: { agentIds: [agentId], limit } });
  if (page.nextCursor || page.items.length === 0 || page.items.length > limit) return prompts;
  const messages = await cursorAgentApi().messages.list(agentId, {
    runtime: "local",
    cwd: workingDirectory,
    store,
    limit: limit + 1,
  });
  if (messages.length > limit) return prompts;
  let remaining = MAX_TRANSCRIPT_BYTES;
  const seen = new Set<string>();
  for (const { type, agent_id, message } of messages) {
    if (type !== "user" || agent_id !== agentId || !isObject(message)) continue;
    const turn = message.turn;
    if (!isObject(turn) || turn.case !== "agentConversationTurn" || !isObject(turn.value)) continue;
    const user = turn.value.userMessage;
    if (!isObject(user)) continue;
    const at = typeof user.startedAtMs === "bigint" ? Number(user.startedAtMs) : user.startedAtMs;
    if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0) continue;
    const matches = page.items.filter(
      (run) =>
        run.agentId === agentId &&
        run.startedAt != null &&
        run.startedAt <= at &&
        (run.endedAt == null || run.endedAt >= at),
    );
    const match = matches.length === 1 ? matches[0] : undefined;
    if (match?.endedAt == null) continue;
    const id = match.runId;
    if (seen.has(id)) {
      prompts.delete(id);
      continue;
    }
    seen.add(id);
    if (!nonBlank(user.text)) continue;
    const bytes = Buffer.byteLength(user.text);
    if (bytes > MAX_MESSAGE_TEXT_BYTES || bytes > remaining) continue;
    remaining -= bytes;
    const text = stripSystemInstructions(user.text);
    if (nonBlank(text)) prompts.set(id, text);
  }
  return prompts;
}

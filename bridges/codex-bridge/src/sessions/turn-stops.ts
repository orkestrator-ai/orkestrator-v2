/**
 * Who really stopped a turn, per thread, kept as long as the rollout is.
 *
 * Codex ends a turn it loses with its process the way it ends one the user
 * stopped: `turn_aborted`, reason `interrupted`. The rollout cannot tell the
 * two apart, so a reload blamed the user for both. The bridge knows, and
 * writes it down here: a stop when it is asked for, a lost turn when recovery
 * settles it. Keyed by thread, not by tab session, so a conversation reopened
 * from the history list finds it too.
 *
 * One JSON line per record, appended; the last line for a turn wins.
 */
import { appendFile, mkdir, open } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NativeAgentInterruptionSource } from "@orkestrator/protocol/native-agent";
import { codexBridgeStateDir } from "../bridge-state-dir.js";

/** `restart`: nobody stopped it; its Codex process or its bridge went away. */
export type TurnStopCause = NativeAgentInterruptionSource | "restart";

const CAUSES: ReadonlySet<unknown> = new Set<TurnStopCause>([
  "user",
  "session",
  "system",
  "provider",
  "restart",
]);

const MAX_TURN_ID_CHARS = 2_048;
/** Newest bytes read back: thousands of stops, and a bound on a damaged file. */
export const MAX_TURN_STOPS_READ_BYTES = 256 * 1024;

export function turnStopsPath(codexHome: string, threadId: string): string | undefined {
  const safe = threadId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 200);
  if (!safe || safe === "." || safe === "..") return undefined;
  return join(codexBridgeStateDir(codexHome), "turn-stops", `${safe}.jsonl`);
}

// Only unfinished appends live here; a read in this process waits for them.
const writes = new Map<string, Promise<void>>();

async function append(path: string, lines: string): Promise<void> {
  const pending = (writes.get(path) ?? Promise.resolve())
    .then(async () => {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await appendFile(path, lines, { mode: 0o600 });
    })
    .catch(() => {});
  writes.set(path, pending);
  await pending;
  if (writes.get(path) === pending) writes.delete(path);
}

// The leading newline ends a line a crash cut short, so it spoils only itself.
function recordLine(turnId: string, by: TurnStopCause): string {
  return `\n${JSON.stringify({ turnId, by })}\n`;
}

/** Never rejects: a lost record costs a row its cause, never the turn. */
export async function recordTurnStop(
  codexHome: string,
  threadId: string,
  turnId: string,
  by: TurnStopCause,
): Promise<void> {
  const path = turnStopsPath(codexHome, threadId);
  if (!path || !turnId || turnId.length > MAX_TURN_ID_CHARS) return;
  await append(path, recordLine(turnId, by));
}

/** Every recorded stop of a thread, by turn id; empty when there are none. */
export async function readTurnStops(
  codexHome: string,
  threadId: string,
): Promise<Map<string, TurnStopCause>> {
  const stops = new Map<string, TurnStopCause>();
  const path = turnStopsPath(codexHome, threadId);
  if (!path) return stops;
  await writes.get(path);
  let contents: string;
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const length = Math.min(size, MAX_TURN_STOPS_READ_BYTES);
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await file.read(buffer, 0, length, size - length);
      contents = buffer.subarray(0, bytesRead).toString("utf8");
    } finally {
      await file.close();
    }
  } catch {
    // Most threads never had a stop.
    return stops;
  }
  for (const line of contents.split("\n")) {
    if (!line) continue;
    try {
      const { turnId, by } = JSON.parse(line) as Record<string, unknown>;
      if (typeof turnId !== "string" || !turnId || turnId.length > MAX_TURN_ID_CHARS) continue;
      if (CAUSES.has(by)) stops.set(turnId, by as TurnStopCause);
    } catch {
      // A torn or foreign line says nothing about any other turn.
    }
  }
  return stops;
}

/** A fork's rollout copies its parent's turns, ids and all. */
export async function inheritTurnStops(
  codexHome: string,
  parentThreadId: string,
  forkThreadId: string,
): Promise<void> {
  const path = turnStopsPath(codexHome, forkThreadId);
  if (!path || parentThreadId === forkThreadId) return;
  const stops = await readTurnStops(codexHome, parentThreadId);
  if (stops.size === 0) return;
  await append(path, Array.from(stops, ([turnId, by]) => recordLine(turnId, by)).join(""));
}

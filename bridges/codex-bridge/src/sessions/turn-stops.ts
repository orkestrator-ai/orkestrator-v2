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
 * One JSON line per record, appended; the first cause written for a turn wins,
 * so nothing that happens to a stopped or lost turn afterwards can rewrite it.
 */
import { createReadStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { NativeAgentInterruptionSource } from "@orkestrator/protocol/native-agent";
import { codexBridgeStateDir } from "../bridge-state-dir.js";

/** `restart`: nobody stopped it; its Codex process or its bridge went away. */
export type TurnStopCause = NativeAgentInterruptionSource | "restart";

export interface TurnStop {
  by: TurnStopCause;
  /**
   * The turn really ended by this cause; false while a stop was only asked for,
   * which the turn may have outrun by finishing or failing first.
   */
  settled: boolean;
}

const CAUSES: ReadonlySet<unknown> = new Set<TurnStopCause>([
  "user",
  "session",
  "system",
  "provider",
  "restart",
]);

const MAX_TURN_ID_CHARS = 2_048;
/** Room for the longest id with every character escaped; a longer line is damage. */
const MAX_LINE_CHARS = 16 * 1024;
/**
 * Turns remembered from one file, the oldest dropped first. The whole file is
 * read, because a replay covers the whole rollout; this only bounds the memory a
 * damaged file can take, far above the stops any conversation collects.
 */
const MAX_STOPPED_TURNS = 100_000;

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
function recordLine(turnId: string, { by, settled }: TurnStop): string {
  return `\n${JSON.stringify({ turnId, by, ...(settled ? { settled } : {}) })}\n`;
}

/** Never rejects: a lost record costs a row its cause, never the turn. */
export async function recordTurnStop(
  codexHome: string,
  threadId: string,
  turnId: string,
  stop: TurnStop,
): Promise<void> {
  const path = turnStopsPath(codexHome, threadId);
  if (!path || !turnId || turnId.length > MAX_TURN_ID_CHARS) return;
  await append(path, recordLine(turnId, stop));
}

/** Every recorded stop of a thread, by turn id; empty when there are none. */
export async function readTurnStops(
  codexHome: string,
  threadId: string,
): Promise<Map<string, TurnStop>> {
  const stops = new Map<string, TurnStop>();
  const path = turnStopsPath(codexHome, threadId);
  if (!path) return stops;
  await writes.get(path);
  try {
    let rest = "";
    for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
      const lines = (rest + String(chunk)).split("\n");
      // One character over the limit still marks the line as too long.
      rest = lines.pop()!.slice(0, MAX_LINE_CHARS + 1);
      for (const line of lines) noteLine(stops, line);
    }
    noteLine(stops, rest);
  } catch {
    // Most threads never had a stop.
  }
  return stops;
}

function noteLine(stops: Map<string, TurnStop>, line: string): void {
  if (!line || line.length > MAX_LINE_CHARS) return;
  try {
    const { turnId, by, settled } = JSON.parse(line) as Record<string, unknown>;
    if (typeof turnId !== "string" || !turnId || turnId.length > MAX_TURN_ID_CHARS) return;
    if (!CAUSES.has(by)) return;
    const known = stops.get(turnId);
    if (known) {
      if (settled === true) known.settled = true;
      return;
    }
    stops.set(turnId, { by: by as TurnStopCause, settled: settled === true });
    if (stops.size > MAX_STOPPED_TURNS) stops.delete(stops.keys().next().value!);
  } catch {
    // A torn or foreign line says nothing about any other turn.
  }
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
  await append(path, Array.from(stops, ([turnId, stop]) => recordLine(turnId, stop)).join(""));
}

import { describe, expect, test } from "bun:test";
import { TERMINAL_STATE_TARGET_BYTES } from "@orkestrator/protocol/terminal-history";
import type { TerminalHistory } from "./history.js";
import { useTerminalHistoryHarness } from "./history-test-support.js";

/**
 * A terminal checkpoint serialises the headless screen once in a steady state
 * (efficiency finding G-4): it starts at the scrollback depth that fitted last
 * time, with no measuring-only pass of the screen alone.
 */
const { createHistory, temporaryDirectory } = useTerminalHistoryHarness(() => undefined);

type SessionInternals = {
  serializer: { serialize(options?: { scrollback?: number }): string };
  lastCheckpointAt: number;
  terminal: { buffer: { active: { baseY: number } } };
};

/** Counts the serialiser's passes over one session's screen. */
function countSerializations(target: TerminalHistory, sessionId: string) {
  const session = (target as unknown as { sessions: Map<string, SessionInternals> }).sessions.get(
    sessionId,
  )!;
  const original = session.serializer.serialize.bind(session.serializer);
  const depths: number[] = [];
  const sizes: number[] = [];
  session.serializer.serialize = (options) => {
    depths.push(options?.scrollback ?? -1);
    const output = original(options);
    sizes.push(Buffer.byteLength(output, "utf8"));
    return output;
  };
  return { session, depths, sizes };
}

function serializedState(target: TerminalHistory, session: SessionInternals): string {
  return (
    target as unknown as {
      serializedState(session: SessionInternals, source: "snapshot"): string;
    }
  ).serializedState(session, "snapshot");
}

/** Lines whose every cell changes colour, so each serialises to many bytes. */
function colourfulLines(count: number, cols: number): string {
  let line = "";
  for (let cell = 0; cell < cols; cell += 1) line += `\x1b[3${cell % 8}m${cell % 10}`;
  return `${line}\x1b[0m\r\n`.repeat(count);
}

async function configured(sessionId: string, cols = 80, rows = 24) {
  const created = createHistory();
  created.configure({
    sessionId,
    dataDir: await temporaryDirectory(),
    stableIdentity: `local\0environment\0${sessionId}`,
    cols,
    rows,
  });
  return created;
}

describe("terminal checkpoint serialisation", () => {
  test("a checkpoint of an unchanged-size session serialises the screen once", async () => {
    const target = await configured("steady");
    const { session, depths } = countSerializations(target, "steady");

    // The first output checkpoints at once (no checkpoint has run yet).
    target.append("steady", "line one\r\n", 1, 1);
    await target.settled();
    expect(depths).toHaveLength(1);

    session.lastCheckpointAt = 0;
    target.append("steady", "line two\r\n", 2, 1);
    await target.settled();
    expect(depths).toHaveLength(2);
    // No pass of the screen alone just to measure it.
    expect(depths).not.toContain(0);
  });

  test("a session that outgrew its depth converges under the target, then serialises once", async () => {
    const cols = 160;
    const target = await configured("growing", cols, 24);
    const { session, depths, sizes } = countSerializations(target, "growing");
    target.append("growing", "start\r\n", 1, 1);
    await target.settled();
    expect(depths).toEqual([2_000]);

    // Over a mebibyte of output checkpoints at once, and outgrows the depth.
    depths.length = 0;
    sizes.length = 0;
    target.append("growing", colourfulLines(1_500, cols), 2, 1);
    await target.settled();
    expect(depths.length).toBeGreaterThan(1);
    expect(sizes[0]!).toBeGreaterThan(TERMINAL_STATE_TARGET_BYTES);
    expect(sizes.at(-1)!).toBeLessThanOrEqual(TERMINAL_STATE_TARGET_BYTES);

    // The next checkpoint starts at the depth that fitted.
    depths.length = 0;
    session.lastCheckpointAt = 0;
    target.append("growing", "x\r\n", 3, 1);
    await target.settled();
    expect(depths).toHaveLength(1);

    // A snapshot shares the remembered depth, and more output of the same
    // weight still converges under the target.
    target.append("growing", colourfulLines(500, cols), 4, 1);
    await target.settled();
    depths.length = 0;
    sizes.length = 0;
    const later = serializedState(target, session);
    expect(Buffer.byteLength(later, "utf8")).toBeLessThanOrEqual(TERMINAL_STATE_TARGET_BYTES);
    expect(depths).toHaveLength(1);
  });

  test("a session whose output shrank gets its depth back", async () => {
    const cols = 160;
    const target = await configured("shrinking", cols, 24);
    const { session, depths } = countSerializations(target, "shrinking");
    target.append("shrinking", colourfulLines(1_500, cols), 1, 1);
    await target.settled();
    serializedState(target, session);
    const shallow = depths.at(-1)!;
    expect(shallow).toBeLessThan(2_000);

    // Plain lines push the heavy ones out of the scrollback the depth covers.
    target.append("shrinking", "plain\r\n".repeat(2_000), 2, 1);
    await target.settled();
    depths.length = 0;
    serializedState(target, session);
    expect(depths.at(-1)!).toBeGreaterThan(shallow);
  });
});

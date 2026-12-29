import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inheritTurnStops,
  readTurnStops,
  recordTurnStop,
  turnStopsPath,
  type TurnStop,
} from "./turn-stops.js";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ork-turn-stops-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const LOST: TurnStop = { by: "restart", settled: true };
const asked = (by: "user" | "session"): TurnStop => ({ by, settled: false });

function manyStops(count: number): string {
  return Array.from(
    { length: count },
    (_, index) => `${JSON.stringify({ turnId: `later-${index}`, by: "user", settled: true })}\n`,
  ).join("");
}

describe("turn stops", () => {
  test("a thread with none reads empty, and the first cause written for a turn wins", async () => {
    expect(await readTurnStops(home, "thread")).toEqual(new Map());
    // Not awaited: a read waits for this process's own writes.
    void recordTurnStop(home, "thread", "a", asked("user"));
    void recordTurnStop(home, "thread", "b", LOST);
    void recordTurnStop(home, "thread", "a", { by: "system", settled: true });
    void recordTurnStop(home, "thread", "b", asked("user"));
    expect(await readTurnStops(home, "thread")).toEqual(
      new Map<string, TurnStop>([
        // The later record says the turn did end by the stop, not whose it was.
        ["a", { by: "user", settled: true }],
        ["b", LOST],
      ]),
    );
    expect(await readTurnStops(home, "other")).toEqual(new Map());
    expect(statSync(turnStopsPath(home, "thread")!).mode & 0o777).toBe(0o600);
  });

  test("torn, foreign, malformed and endless lines spoil only themselves", async () => {
    await recordTurnStop(home, "thread", "a", asked("user"));
    const path = turnStopsPath(home, "thread")!;
    appendFileSync(path, 'null\n[]\n{"turnId":"x","by":"nobody"}\n{"turnId":7,"by":"user"}\n{"tur');
    await recordTurnStop(home, "thread", "b", LOST);
    appendFileSync(path, "x".repeat(300 * 1024));
    await recordTurnStop(home, "thread", "c", LOST);
    expect([...(await readTurnStops(home, "thread"))]).toEqual([
      ["a", asked("user")],
      ["b", LOST],
      ["c", LOST],
    ]);
  });

  test("an early record outlives any number of later ones, in a fork too", async () => {
    await recordTurnStop(home, "thread", "early", LOST);
    const path = turnStopsPath(home, "thread")!;
    appendFileSync(path, manyStops(6_000));
    expect(statSync(path).size).toBeGreaterThan(256 * 1024);
    await inheritTurnStops(home, "thread", "fork");
    for (const thread of ["thread", "fork"]) {
      const stops = await readTurnStops(home, thread);
      expect(stops.size).toBe(6_001);
      expect(stops.get("early")).toEqual(LOST);
      expect(stops.get("later-5999")).toEqual({ by: "user", settled: true });
    }
  });

  test("a write that cannot land is swallowed, and an unusable id is not written", async () => {
    await recordTurnStop(home, "..", "a", LOST);
    await recordTurnStop(home, "thread", "", LOST);
    await recordTurnStop(home, "thread", "x".repeat(3_000), LOST);
    expect(await readTurnStops(home, "thread")).toEqual(new Map());
    const file = join(home, "not-a-directory");
    writeFileSync(file, "");
    await recordTurnStop(file, "thread", "a", LOST);
    expect(await readTurnStops(file, "thread")).toEqual(new Map());
  });

  test("a fork inherits its parent's records and keeps its own afterwards", async () => {
    await inheritTurnStops(home, "parent", "fork");
    expect(await readTurnStops(home, "fork")).toEqual(new Map());
    await recordTurnStop(home, "parent", "a", LOST);
    await inheritTurnStops(home, "parent", "fork");
    await recordTurnStop(home, "fork", "b", asked("user"));
    expect([...(await readTurnStops(home, "fork"))]).toEqual([
      ["a", LOST],
      ["b", asked("user")],
    ]);
    expect([...(await readTurnStops(home, "parent"))]).toEqual([["a", LOST]]);
  });
});

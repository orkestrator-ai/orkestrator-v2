import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  inheritTurnStops,
  MAX_TURN_STOPS_READ_BYTES,
  readTurnStops,
  recordTurnStop,
  turnStopsPath,
} from "./turn-stops.js";

let home = "";
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "ork-turn-stops-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("turn stops", () => {
  test("a thread with none reads empty, and the last record for a turn wins", async () => {
    expect(await readTurnStops(home, "thread")).toEqual(new Map());
    // Not awaited: a read waits for this process's own writes.
    void recordTurnStop(home, "thread", "a", "user");
    void recordTurnStop(home, "thread", "b", "user");
    void recordTurnStop(home, "thread", "a", "restart");
    expect(await readTurnStops(home, "thread")).toEqual(
      new Map([
        ["a", "restart"],
        ["b", "user"],
      ] as const),
    );
    expect(await readTurnStops(home, "other")).toEqual(new Map());
    expect(statSync(turnStopsPath(home, "thread")!).mode & 0o777).toBe(0o600);
  });

  test("torn, foreign and malformed lines spoil only themselves", async () => {
    await recordTurnStop(home, "thread", "a", "user");
    const path = turnStopsPath(home, "thread")!;
    appendFileSync(path, 'null\n[]\n{"turnId":"x","by":"nobody"}\n{"turnId":7,"by":"user"}\n{"tur');
    await recordTurnStop(home, "thread", "b", "restart");
    expect([...(await readTurnStops(home, "thread"))]).toEqual([
      ["a", "user"],
      ["b", "restart"],
    ]);
  });

  test("only the newest bytes of an oversized file are read", async () => {
    await recordTurnStop(home, "thread", "old", "user");
    const path = turnStopsPath(home, "thread")!;
    appendFileSync(path, "x".repeat(MAX_TURN_STOPS_READ_BYTES));
    await recordTurnStop(home, "thread", "new", "restart");
    expect([...(await readTurnStops(home, "thread"))]).toEqual([["new", "restart"]]);
  });

  test("a write that cannot land is swallowed, and an unusable id is not written", async () => {
    await recordTurnStop(home, "..", "a", "user");
    await recordTurnStop(home, "thread", "", "user");
    await recordTurnStop(home, "thread", "x".repeat(3_000), "user");
    expect(await readTurnStops(home, "thread")).toEqual(new Map());
    const file = join(home, "not-a-directory");
    writeFileSync(file, "");
    await recordTurnStop(file, "thread", "a", "user");
    expect(await readTurnStops(file, "thread")).toEqual(new Map());
  });

  test("a fork inherits its parent's records and keeps its own afterwards", async () => {
    await inheritTurnStops(home, "parent", "fork");
    expect(await readTurnStops(home, "fork")).toEqual(new Map());
    await recordTurnStop(home, "parent", "a", "restart");
    await inheritTurnStops(home, "parent", "fork");
    await recordTurnStop(home, "fork", "b", "user");
    expect([...(await readTurnStops(home, "fork"))]).toEqual([
      ["a", "restart"],
      ["b", "user"],
    ]);
    expect([...(await readTurnStops(home, "parent"))]).toEqual([["a", "restart"]]);
  });
});

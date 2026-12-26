import { describe, expect, test } from "bun:test";
import {
  keptAddressFindingsTurns,
  MAX_KEPT_ADDRESS_FINDINGS_TURNS,
  nextAddressFindingsTurns,
} from "./address-findings-turns.js";
import { minute, PRIVATE } from "./test-support.js";

const at = (start: number, end?: number) => ({
  startedAt: minute(start),
  ...(end === undefined ? {} : { completedAt: minute(end) }),
});
const snapshot = (fix?: object, prepare: object | undefined = at(0, 3)) => ({
  stepRuntimes: { prepare, ...(fix ? { "address-findings": fix } : {}) },
});

describe("the Address Findings turns a review keeps", () => {
  test("gain a turn when the next one replaces it, with its times and nothing else", () => {
    const first = { ...at(10, 15), tokenCount: 5, error: PRIVATE };
    expect(nextAddressFindingsTurns({ snapshot: snapshot(first) }, snapshot(at(20)))).toEqual([
      at(10, 15),
    ]);
    // A turn that was stopped has no end.
    expect(nextAddressFindingsTurns({ snapshot: snapshot(at(10)) }, snapshot(at(20)))).toEqual([
      at(10),
    ]);
  });

  test("do not hold the turn the review still holds", () => {
    expect(nextAddressFindingsTurns(undefined, snapshot(at(10)))).toBeUndefined();
    expect(nextAddressFindingsTurns({ snapshot: snapshot() }, snapshot(at(10)))).toBeUndefined();
    expect(
      nextAddressFindingsTurns({ snapshot: snapshot(at(10)) }, snapshot(at(10, 15))),
    ).toBeUndefined();
    const kept = { snapshot: snapshot(), addressFindingsTurns: [at(10, 15)] };
    expect(nextAddressFindingsTurns(kept, snapshot(at(10, 15)))).toBeUndefined();
  });

  test("stay when a later step restarts, and go when preparation does", () => {
    const previous = { snapshot: snapshot(at(20, 25)), addressFindingsTurns: [at(10, 15)] };
    expect(nextAddressFindingsTurns(previous, snapshot())).toEqual([at(10, 15), at(20, 25)]);
    expect(nextAddressFindingsTurns(previous, {})).toBeUndefined();
    expect(nextAddressFindingsTurns(previous, snapshot(undefined, at(30)))).toBeUndefined();
  });

  test("never pass their limit; the oldest go first", () => {
    let stored: { snapshot: unknown; addressFindingsTurns?: unknown } = {
      snapshot: snapshot(at(10, 11)),
    };
    const turns = MAX_KEPT_ADDRESS_FINDINGS_TURNS + 5;
    for (let turn = 1; turn <= turns; turn += 1) {
      const next = snapshot(at(10 + turn * 2, 11 + turn * 2));
      stored = {
        snapshot: next,
        addressFindingsTurns: nextAddressFindingsTurns(stored, next),
      };
    }
    const kept = keptAddressFindingsTurns(stored);
    expect(kept).toHaveLength(MAX_KEPT_ADDRESS_FINDINGS_TURNS);
    expect(kept.at(-1)).toEqual(at(8 + turns * 2, 9 + turns * 2));
  });

  describe("note the round a turn opened", () => {
    /** A review with this turn whose test history holds runs as [start, round from 0]. */
    const tested = (fix: object, ...runs: [number, unknown][]) => ({
      ...snapshot(fix),
      testing: {
        history: runs.map(([start, iteration]) => ({ startedAt: minute(start), iteration })),
      },
    });

    test("while the test run before it is known, and keep it once that is gone", () => {
      const first = { snapshot: tested(at(10, 15)) };
      // The first turn follows no test run, and the second follows the first run.
      const started = tested(at(30), [20, 0]);
      const noted = nextAddressFindingsTurns(first, started);
      expect(noted).toEqual([at(10, 15), { ...at(30), round: 2 }]);
      // Only later runs are left when the turn ends, and when another replaces it.
      const ended = tested(at(30, 35), [40, 1], [50, 1]);
      const running = { snapshot: started, addressFindingsTurns: noted };
      const kept = nextAddressFindingsTurns(running, ended);
      expect(kept).toEqual(noted);
      const done = { snapshot: ended, addressFindingsTurns: kept };
      const replaced = tested(at(60), [40, 1], [50, 1]);
      expect(nextAddressFindingsTurns(done, replaced)).toEqual([
        at(10, 15),
        { ...at(30, 35), round: 2 },
        { ...at(60), round: 3 },
      ]);
    });

    test("from the newest run before it, also one noted in the same save", () => {
      const previous = { snapshot: tested(at(10, 15), [20, 0]) };
      expect(nextAddressFindingsTurns(previous, tested(at(40), [20, 0], [30, 1]))).toEqual([
        at(10, 15),
        { ...at(40), round: 3 },
      ]);
    });

    test("from the replaced snapshot when this save dropped that run", () => {
      const previous = { snapshot: tested(at(30, 35), [20, 0]) };
      expect(nextAddressFindingsTurns(previous, tested(at(30, 35), [40, 1]))).toEqual([
        { ...at(30), round: 2 },
      ]);
    });

    test("and none that is not a round", () => {
      for (const round of [0, -1, 1.5, "2", null, PRIVATE]) {
        expect(
          keptAddressFindingsTurns({ addressFindingsTurns: [{ ...at(10, 15), round }] }),
        ).toEqual([at(10, 15)]);
        const previous = { snapshot: tested(at(10, 15), [5, round === 0 ? -1 : round]) };
        expect(nextAddressFindingsTurns(previous, tested(at(20)))).toEqual([at(10, 15)]);
      }
    });
  });

  test("are read from any shape another version may have stored", () => {
    for (const addressFindingsTurns of [undefined, null, PRIVATE, {}, [null, 1, {}, [PRIVATE]]]) {
      expect(keptAddressFindingsTurns({ addressFindingsTurns })).toEqual([]);
    }
    expect(
      keptAddressFindingsTurns({
        addressFindingsTurns: [
          { startedAt: PRIVATE },
          { startedAt: minute(10), completedAt: PRIVATE, prompt: PRIVATE },
        ],
      }),
    ).toEqual([at(10)]);
    for (const stored of [undefined, null, PRIVATE, { stepRuntimes: PRIVATE }]) {
      expect(nextAddressFindingsTurns({ snapshot: stored }, stored)).toBeUndefined();
    }
  });
});

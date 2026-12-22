import { describe, expect, test } from "bun:test";
import {
  AttentionBadge,
  type AttentionDecision,
  type AttentionWindowContents,
} from "../electron/attention-badge";

function harness(
  platform: NodeJS.Platform = "darwin",
  setBadgeCount: (count: number) => unknown = () => true,
) {
  const counts: number[] = [];
  /** What each window was sent about the others' decisions. */
  const told = new Map<number, AttentionDecision[][]>();
  const windows = new Map<number, { contents: AttentionWindowContents; close: () => void }>();
  const badge = new AttentionBadge({
    platform,
    setBadgeCount: (count) => {
      counts.push(count);
      return setBadgeCount(count);
    },
    lookup: (id) => windows.get(id)?.contents,
  });
  const open = (id: number) => {
    let destroyed = false;
    let closed: (() => void) | null = null;
    windows.set(id, {
      contents: {
        id,
        isDestroyed: () => destroyed,
        send: (channel, decisions) => {
          expect(channel).toBe("orkestrator:window:attention-decisions");
          told.set(id, [...(told.get(id) ?? []), decisions]);
        },
        once: (_event, listener) => {
          closed = listener;
        },
      },
      close: () => {
        destroyed = true;
        closed?.();
      },
    });
    return {
      report: (environments: string[], viewing: string | null = null) =>
        badge.report({ sender: { id } }, { environments, viewing }),
      share: (decisions: AttentionDecision[]) => badge.share({ sender: { id } }, decisions),
      told: () => told.get(id) ?? [],
      close: () => windows.get(id)!.close(),
    };
  };
  return { badge, counts, open };
}

describe("the app icon's count", () => {
  test("windows that list the same environments are counted once, and closing one keeps the other's", () => {
    const { counts, open } = harness();
    const first = open(1);
    const second = open(2);
    first.report(["a", "b"]);
    second.report(["b", "a", "c"]);
    expect(counts).toEqual([2, 3]);
    first.close();
    expect(counts).toEqual([2, 3]);
    second.report([]);
    expect(counts).toEqual([2, 3, 0]);
  });

  test("the badge goes when the last window closes", () => {
    const { counts, open } = harness();
    const only = open(1);
    only.report(["a"]);
    only.close();
    expect(counts).toEqual([1, 0]);
  });

  test("a system without a badge changes nothing", () => {
    const windows = harness("win32");
    windows.open(1).report(["a"]);
    expect(windows.counts).toEqual([]);
    const refusing = harness("linux", () => {
      throw new Error("no launcher");
    });
    expect(() => refusing.open(1).report(["a"])).not.toThrow();
    const unsupported = harness("linux", () => false);
    expect(() => unsupported.open(1).report(["a"])).not.toThrow();
  });

  test("rejects a malformed report and ignores an unknown sender", () => {
    const { badge, counts } = harness();
    for (const value of [null, {}, { environments: [1], viewing: null }, { environments: ["a"] }])
      expect(() => badge.report({ sender: { id: 1 } }, value)).toThrow("Expected");
    badge.report({ sender: { id: 9 } }, { environments: ["a"], viewing: null });
    expect(counts).toEqual([]);
  });

  test("a long report counts in full, up to as many as a window can list", () => {
    const { counts, open } = harness();
    const only = open(1);
    const keys = (count: number) => Array.from({ length: count }, (_, index) => `env-${index}`);
    only.report(keys(5_000));
    only.report(keys(5_001));
    expect(counts).toEqual([5_000, 5_001]);
    expect(() => only.report(keys(250_001))).toThrow("Expected");
  });
});

describe("what one window settled", () => {
  const read = { key: "row-a", removed: false };
  const dismissed = { key: "row-b", removed: true };

  test("reaches the others once each, and a dismissal outweighs a read", () => {
    const { open } = harness();
    const [first, second, third] = [open(1), open(2), open(3)];
    first.share([]);
    second.share([]);
    third.share([]);
    first.share([read, dismissed]);
    expect(first.told()).toEqual([]);
    expect(second.told()).toEqual([[read, dismissed]]);
    // The second window settles the same alerts; only the first hears of it.
    second.share([{ key: "row-a", removed: true }, dismissed]);
    expect(first.told()).toEqual([[{ key: "row-a", removed: true }, dismissed]]);
    expect(third.told().at(-1)).toEqual([{ key: "row-a", removed: true }, dismissed]);
    // Resolved everywhere: nothing is left to say.
    first.share([]);
    second.share([]);
    expect(third.told().at(-1)).toEqual([]);
  });

  test("is told to a window that opens or reloads, and forgotten with the window it came from", () => {
    const { open } = harness();
    const first = open(1);
    first.share([read]);
    const second = open(2);
    second.share([]);
    second.share([]);
    expect(second.told()).toEqual([[read], [read]]);
    first.close();
    second.share([]);
    expect(second.told()).toHaveLength(2);
    expect(() => second.share([{ key: 1 } as never])).toThrow("Expected");
  });
});

describe("which window notifies", () => {
  test("one window shows an event, and none while a focused window shows its environment", () => {
    const { badge, open } = harness();
    const first = open(1);
    first.report([], "a");
    open(2).report([]);
    expect(badge.claim("event-1", "a")).toBe(false);
    expect(badge.claim("event-2", "b")).toBe(true);
    expect(badge.claim("event-2", "b")).toBe(false);
    // An event always names its environment, so none escapes the focused window.
    expect(() => badge.claim("event-3", null)).toThrow("Expected");
    first.report([], null);
    expect(badge.claim("event-4", "a")).toBe(true);
    expect(() => badge.claim("", "a")).toThrow("Expected");
  });
});

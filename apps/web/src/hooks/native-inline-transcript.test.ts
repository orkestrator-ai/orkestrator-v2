import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { PushKeyChange } from "@orkestrator/protocol/push-client";
import { PUSH_INLINE_ALIGN_MS } from "@orkestrator/protocol/push-inline-transcript";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import { NativeInlineTranscript } from "./native-inline-transcript";

let clock: ManualClock;
let view: { held: string | undefined; busy: boolean; refuse: string | null };
let log: string[];
let controller: NativeInlineTranscript;

beforeEach(() => {
  clock = new ManualClock();
  view = { held: "a", busy: false, refuse: null };
  log = [];
  controller = new NativeInlineTranscript(
    {
      heldToken: () => view.held,
      busy: () => view.busy,
      apply: (base, link) => {
        if (base !== view.held || link.token === view.refuse) return false;
        view.held = link.token;
        log.push(link.token);
        return true;
      },
      read: () => log.push("read"),
      applied: (elapsedMs) => log.push(`applied ${elapsedMs}`),
      discarded: () => log.push("discarded"),
    },
    {
      now: () => clock.now(),
      set: (run, ms) => clock.setTimeout(run, ms),
      clear: (handle) => clock.clearTimeout(handle),
    },
  );
});
afterEach(() => {
  controller.reset();
  expect(clock.pendingCount()).toBe(0);
});

const change = (parts: string[] | null, base?: string, ...tokens: string[]): PushKeyChange => ({
  topic: "native-session",
  key: "k",
  parts,
  reason: "frame",
  ...(base ? { transcript: { base, links: tokens.map((token) => ({ token, delta: {} })) } } : {}),
});

describe("NativeInlineTranscript", () => {
  test("a delta for the held view is the whole change: no read", () => {
    expect(controller.accept(change(["transcript"], "a", "b", "c"))).toBe(true);
    expect(log).toEqual(["b", "c", "applied 0"]);
  });

  test("a plain signal, and a state change, are read", () => {
    expect(controller.accept(change(["transcript"]))).toBe(false);
    expect(controller.accept(change(null))).toBe(false);
    expect(controller.accept(change(["state"]))).toBe(false);
    // The text applies at once; the state part still needs its read.
    expect(controller.accept(change(["transcript", "state"], "a", "b"))).toBe(false);
    expect(log).toEqual(["b", "applied 0"]);
  });

  test("a delta for another view, or one that does not fit, is discarded and read", () => {
    expect(controller.accept(change(["transcript"], "z", "y"))).toBe(false);
    view.refuse = "c";
    expect(controller.accept(change(["transcript"], "a", "b", "c", "d"))).toBe(false);
    expect(log).toEqual(["discarded", "b", "discarded"]);
  });

  test("with no view held it reads without counting a discard", () => {
    view.held = undefined;
    expect(controller.accept(change(["transcript"], "a", "b"))).toBe(false);
    expect(log).toEqual([]);
  });

  test("deltas under a read in flight wait for it and continue from its view", () => {
    controller.readStarted();
    view.busy = true;
    expect(controller.accept(change(["transcript"], "a", "b"))).toBe(true);
    clock.advance(300);
    expect(controller.accept(change(["transcript"], "b", "c"))).toBe(true);
    expect(log).toEqual([]);
    // The read answered with the view the first delta produced.
    view.held = "b";
    view.busy = false;
    controller.readSettled();
    expect(log).toEqual(["c", "applied 300"]);
  });

  test("a view newer than every frame waits for its frame instead of reading again", () => {
    controller.readStarted();
    view.busy = true;
    controller.accept(change(["transcript"], "a", "b"));
    view.held = "c";
    view.busy = false;
    controller.readSettled();
    expect(log).toEqual([]);
    clock.advance(PUSH_INLINE_ALIGN_MS - 1);
    expect(controller.accept(change(["transcript"], "b", "c", "d"))).toBe(true);
    expect(log[0]).toBe("d");
    expect(clock.pendingCount()).toBe(0);
  });

  test("and reads once when that frame never comes", () => {
    controller.readStarted();
    view.busy = true;
    controller.accept(change(["transcript"], "a", "b"));
    view.held = "elsewhere";
    view.busy = false;
    controller.readSettled();
    clock.advance(PUSH_INLINE_ALIGN_MS);
    expect(log).toEqual(["discarded", "read"]);
    clock.advance(10_000);
    expect(log).toHaveLength(2);
  });

  test("reset forgets the queue and its wait", () => {
    controller.readStarted();
    view.busy = true;
    controller.accept(change(["transcript"], "a", "b"));
    controller.reset();
    view.busy = false;
    controller.readSettled();
    expect(log).toEqual([]);
  });
});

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
  controller = new NativeInlineTranscript({
    now: () => clock.now(),
    set: (run, ms) => clock.setTimeout(run, ms),
    clear: (handle) => clock.clearTimeout(handle),
  });
  controller.attach({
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
  });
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

describe("state data and view tokens", () => {
  let held: { transcript: string; shown?: string; state: string | undefined };
  /** Whether the state part of the read in flight is still out; follows `busy` when unset. */
  let stateBusy: boolean | undefined;

  beforeEach(() => {
    held = { transcript: "a", state: "s1" };
    stateBusy = undefined;
    controller.attach({
      heldToken: () => (held.shown ? undefined : held.transcript),
      shownToken: () => held.shown ?? held.transcript,
      busy: () => view.busy,
      stateBusy: () => stateBusy ?? view.busy,
      apply: (_base, link) => {
        held.transcript = link.token;
        log.push(link.token);
        return true;
      },
      state: {
        heldToken: () => held.state,
        apply: (base, link) => {
          if (base !== held.state || link.token === view.refuse) return false;
          held.state = link.token;
          log.push(link.token);
          return true;
        },
      },
      read: () => log.push("read"),
      applied: () => log.push("applied"),
      discarded: () => log.push("discarded"),
    });
  });

  const state = (base: string, ...tokens: string[]): Partial<PushKeyChange> => ({
    parts: ["state"],
    state: { base, links: tokens.map((token) => ({ token, delta: {} })) },
  });

  test("a state delta for the held view is the whole change", () => {
    expect(controller.accept({ ...change(null), ...state("s1", "s2", "s3") })).toBe(true);
    expect(log).toEqual(["s2", "s3"]);
  });

  test("state applies before the text beside it, and a turn change still reads discovery", () => {
    const both = {
      ...change(["transcript"], "a", "b"),
      ...state("s1", "s2"),
      parts: ["transcript", "state", "discovery"],
    };
    expect(controller.accept(both)).toBe(false);
    expect(log).toEqual(["s2", "b", "applied"]);
  });

  test("a state delta that does not fit is read at once, never waited for", () => {
    controller.readStarted();
    view.busy = true;
    expect(controller.accept({ ...change(null), ...state("s1", "s2") })).toBe(true);
    // The read left a view no frame has named yet.
    held.state = "s9";
    view.busy = false;
    controller.readSettled();
    expect(log).toEqual(["discarded", "read"]);
    expect(clock.pendingCount()).toBe(0);
  });

  test("state waits for its own part of a read, never for the transcript beside it", () => {
    controller.readStarted();
    view.busy = true;
    // Both parts are out: the delta could race the read's own answer.
    expect(controller.accept({ ...change(null), ...state("s2", "s3") })).toBe(true);
    expect(controller.accept(change(["transcript"], "a", "b"))).toBe(true);
    expect(log).toEqual([]);
    // The state part answers; the transcript is still loading.
    held.state = "s2";
    stateBusy = false;
    controller.stateReadSettled();
    expect(log).toEqual(["s3"]);
    // An approval that comes now shows now, and the text goes on waiting.
    expect(controller.accept({ ...change(null), ...state("s3", "s4") })).toBe(true);
    expect(log).toEqual(["s3", "s4"]);
    // One for another view is handed back to be read.
    expect(controller.accept({ ...change(null), ...state("s8", "s9") })).toBe(false);
    view.busy = false;
    controller.readSettled();
    expect(log).toEqual(["s3", "s4", "discarded", "b", "applied"]);
  });

  test("state a settled part of a read does not lead to is read", () => {
    controller.readStarted();
    view.busy = true;
    controller.accept({ ...change(null), ...state("s1", "s2") });
    held.state = "s9";
    stateBusy = false;
    controller.stateReadSettled();
    expect(log).toEqual(["discarded", "read"]);
  });

  test("a view named by its token alone is read only when it is not the shown one", () => {
    const named = (tokens: PushKeyChange["tokens"]) =>
      controller.accept({ ...change(["transcript", "state"]), tokens });
    expect(named({ transcript: "a", state: "s1" })).toBe(true);
    expect(named({ transcript: "a", state: "s2" })).toBe(false);
    // One of the two moved to a view the backend could not name.
    expect(named({ transcript: "a" })).toBe(false);
    // A view restored from the cache takes no delta, but can be compared.
    held.shown = "a";
    expect(named({ transcript: "a", state: "s1" })).toBe(true);
    expect(controller.accept(change(["transcript"], "a", "b"))).toBe(false);
  });

  test("a new subscription reads only the views it names that differ", () => {
    const subscribed = (tokens?: PushKeyChange["tokens"]) =>
      controller.accept({ ...change(null), reason: "subscribed", ...(tokens ? { tokens } : {}) });
    expect(subscribed()).toBe(false);
    expect(subscribed({})).toBe(true);
    expect(subscribed({ transcript: "a", state: "s1" })).toBe(true);
    expect(subscribed({ transcript: "b" })).toBe(false);
    // While the opening read runs it waits, and compares what that read left.
    controller.readStarted();
    view.busy = true;
    expect(subscribed({ transcript: "c", state: "s3" })).toBe(true);
    held = { transcript: "c", state: "s3" };
    view.busy = false;
    controller.readSettled();
    expect(log).toEqual([]);
  });
});

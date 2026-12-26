/**
 * Transcript deltas inside push frames (docs/architecture/push-events.md,
 * design D4), end to end: the real gateway, push layer, session service and
 * relay, and viewers that decide with the renderer's own controller.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_NATIVE_AGENT_LIVE_WINDOW } from "@orkestrator/protocol/native-agent";
import { DrainRateEstimator } from "../src/gateway-drain-rate.js";
import {
  AcceptanceStack,
  SESSION,
  runStreamingWire,
  type AcceptanceStackOptions,
  type Viewer,
  type ViewerFaults,
} from "./push-acceptance-fixture.js";
import { startPushRelay } from "./push-relay-fixture.js";

const stacks: AcceptanceStack[] = [];
afterEach(async () => {
  for (const stack of stacks.splice(0)) await stack.stop();
});

async function startStack(options: Partial<AcceptanceStackOptions> = {}) {
  const stack = await AcceptanceStack.start({ push: true, bridge: "revisions", ...options });
  stacks.push(stack);
  stack.bridge.startTurn();
  return stack;
}

/**
 * An open view, up to date. Opening one costs the subscription's read and the
 * read for the observer's first answer, as before; counts start after them.
 */
async function openViewer(stack: AcceptanceStack, name: string, faults: ViewerFaults) {
  const viewer = await stack.addViewer(name, faults);
  await stack.advance(2_000);
  viewer.counters.reads = 0;
  viewer.counters.readsByReason = {};
  viewer.counters.pushFrames = 0;
  return viewer;
}

async function streamFor(stack: AcceptanceStack, ms: number, advance = stack.advance.bind(stack)) {
  for (let elapsed = 0; elapsed < ms; elapsed += 100) {
    stack.bridge.stream();
    await advance(100);
  }
}

const backgroundReads = (viewer: Viewer) => viewer.counters.reads;

/** The viewer shows exactly the transcript a fresh read answers, and never took text back. */
async function expectAuthoritative(stack: AcceptanceStack, viewer: Viewer) {
  const { transcript } = await stack.service.getLiveUpdate({
    ...SESSION,
    viewVersion: 1,
    liveWindow: DEFAULT_NATIVE_AGENT_LIVE_WINDOW,
  });
  if (transcript.status !== "snapshot")
    throw new Error(`expected a snapshot: ${transcript.status}`);
  expect(viewer.inline!.token).toBe(transcript.token);
  expect(JSON.parse(JSON.stringify(viewer.inline!.view!.messages))).toEqual(
    JSON.parse(JSON.stringify(transcript.value.messages)),
  );
  expect(viewer.inline!.reverted).toBe(0);
  expect(viewer.readFailures).toEqual([]);
}

describe("an up-to-date viewer", () => {
  test("gets every streamed change in the event stream, sends no read, and spends at most 400 bytes on each", async () => {
    const inline = await runStreamingWire({ seconds: 20, viewer: { inline: true } });
    expect(inline.updates).toBeGreaterThan(100);
    expect(inline.inlineApplied).toBe(inline.updates);
    expect(inline.reads).toBe(0);
    expect(inline.totalPerUpdate).toBeLessThanOrEqual(400);

    const read = await runStreamingWire({ seconds: 20 });
    expect(read.reads).toBe(read.updates);
    expect(read.inlineApplied).toBe(0);
  }, 60_000);

  test("shows the authoritative transcript, and a state change still costs one read", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "inline", { inline: true, lean: true });
    await streamFor(stack, 12_000);
    await stack.advance(500);
    expect(backgroundReads(viewer)).toBe(0);
    await expectAuthoritative(stack, viewer);

    stack.bridge.moveState();
    await stack.advance(500);
    expect(viewer.stateMarker).toBe(12_000 + stack.bridge.stateRevision);
    expect(viewer.counters.readsByReason).toEqual({ "push-frame": 1 });
    await streamFor(stack, 1_000);
    await stack.advance(500);
    await expectAuthoritative(stack, viewer);
  });

  test("a change over the inline limit is a plain signal, read as before", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "inline", { inline: true, lean: true });
    await streamFor(stack, 1_000);
    await stack.advance(500);
    const { inlineApplied } = viewer.diagnostics();
    stack.bridge.stream(20_000);
    await stack.advance(500);
    expect(viewer.counters.readsByReason).toEqual({ "push-frame": 1 });
    expect(viewer.diagnostics().inlineApplied).toBe(inlineApplied);
    expect(stack.push!.metrics().topics["native-session"].inlineOversize).toBe(1);
    await expectAuthoritative(stack, viewer);
    // The next small one is inline again.
    await streamFor(stack, 1_000);
    await stack.advance(500);
    expect(viewer.counters.reads).toBe(1);
    await expectAuthoritative(stack, viewer);
  });
});

describe("a frame that does not line up", () => {
  test("a held transcript that is not the delta's base is discarded, read, and ends authoritative", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "inline", { inline: true, lean: true });
    await streamFor(stack, 1_000);
    await stack.advance(500);
    // The view is one the frames never led to.
    viewer.inline!.token = "another-view";
    viewer.transcriptToken = "another-view";
    await streamFor(stack, 100);
    await stack.advance(500);
    expect(viewer.diagnostics().inlineDiscarded).toBe(1);
    expect(viewer.counters.readsByReason["push-frame"]).toBe(1);
    await expectAuthoritative(stack, viewer);
  });

  test("a lost frame and a repeated one never lose or repeat text", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "inline", {
      inline: true,
      lean: true,
      duplicateSeq: new Set([4]),
      dropSeq: new Set([8]),
    });
    await streamFor(stack, 3_000);
    await stack.advance(1_500);
    expect(viewer.diagnostics()).toMatchObject({ duplicateFrames: 1, seqGaps: 1 });
    await expectAuthoritative(stack, viewer);
  });

  test("changes pushed while a read is in flight wait for it, and the text never goes back", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "inline", { inline: true, lean: true });
    await streamFor(stack, 1_000);
    await stack.advance(500);
    for (let round = 0; round < 6; round += 1) {
      viewer.holdReads = true;
      viewer.invalidate("test");
      for (let waited = 0; !viewer.readHeld() && waited < 200; waited += 1) await stack.advance(1);
      expect(viewer.readHeld()).toBe(true);
      const shown = viewer.seenRevision;
      await streamFor(stack, 100 + round * 200);
      // Nothing is applied under a read in flight.
      expect(viewer.seenRevision).toBe(shown);
      viewer.releaseReads();
      await stack.settle();
      await streamFor(stack, 300);
    }
    await stack.advance(1_500);
    await expectAuthoritative(stack, viewer);
  });

  test("a read that got ahead of the frames does not start a loop of reads", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "inline", { inline: true, lean: true });
    await streamFor(stack, 1_000);
    // Reads land mid-stream, at every phase of the throttle, without a pause.
    for (let index = 0; index < 5; index += 1) {
      stack.bridge.stream();
      await stack.advance(37 + index * 11);
      viewer.invalidate("test");
      await streamFor(stack, 1_000);
    }
    await stack.advance(1_500);
    const { test: asked, ...others } = viewer.counters.readsByReason;
    expect(asked).toBe(5);
    // At most one repair for each read that was asked for.
    expect(Object.values(others).reduce((sum, count) => sum + count, 0)).toBeLessThanOrEqual(5);
    await expectAuthoritative(stack, viewer);
  });
});

describe("mixed versions and the off switch", () => {
  test("turned off by the operator: only signals are offered, and the viewer reads", async () => {
    const stack = await startStack({ inlineChanges: false });
    const viewer = await openViewer(stack, "inline", { inline: true, lean: true });
    await streamFor(stack, 2_000);
    await stack.advance(500);
    expect(viewer.diagnostics()).toMatchObject({ inlineChanges: 0, inlineApplied: 0 });
    expect(viewer.counters.readsByReason["push-frame"]).toBe(viewer.counters.pushFrames);
    expect(stack.push!.metrics()).toMatchObject({ inlineSent: 0, inlineDropped: 0 });
    await expectAuthoritative(stack, viewer);
  });

  test("a client that does not ask for it gets signals beside one that does", async () => {
    const stack = await startStack();
    const older = await openViewer(stack, "older", { lean: true });
    const newer = await openViewer(stack, "newer", { inline: true, lean: true });
    await streamFor(stack, 2_000);
    await stack.advance(500);
    expect(older.diagnostics().inlineChanges).toBe(0);
    expect(older.counters.reads).toBeGreaterThan(5);
    expect(older.seenRevision).toBe(stack.bridge.revision);
    expect(newer.counters.reads).toBe(0);
    await expectAuthoritative(stack, newer);
  });
});

describe("a session on another node", () => {
  test("the change crosses the link once and reaches every window, with no read", async () => {
    const relay = await startPushRelay(["bk_inline"], stacks);
    try {
      const [nodeId, leaf] = [...relay.leaves][0]!;
      const pushRoute = { command: relay.command, nodeId };
      const first = await leaf.addViewer("first", { inline: true, lean: true, pushRoute });
      const second = await leaf.addViewer("second", { inline: true, lean: true, pushRoute });
      await relay.advance(1_000);
      const frames = relay.crossed.get(nodeId)!;
      frames.length = 0;
      const readsBefore = [first, second].map(backgroundReads);
      await streamFor(leaf, 3_000, relay.advance);
      await relay.advance(500);
      expect([first, second].map(backgroundReads)).toEqual(readsBefore);
      // Each change is in exactly one frame on the link.
      for (let revision = leaf.bridge.revision - 9; revision <= leaf.bridge.revision; revision += 1)
        expect(frames.filter((frame) => frame.includes(`~r${revision}~`))).toHaveLength(1);
      for (const viewer of [first, second]) await expectAuthoritative(leaf, viewer);
    } finally {
      relay.relay.stop();
    }
  });

  test.each([
    ["an older node", { leaf: { inlineChanges: false } }],
    ["an older command node", { command: { inlineChanges: false } }],
  ] as const)("%s: windows read on its signals", async (_name, options) => {
    const relay = await startPushRelay(["bk_inline"], stacks, options);
    try {
      const [nodeId, leaf] = [...relay.leaves][0]!;
      const pushRoute = { command: relay.command, nodeId };
      const viewer = await leaf.addViewer("window", { inline: true, lean: true, pushRoute });
      await relay.advance(1_000);
      await streamFor(leaf, 2_000, relay.advance);
      await relay.advance(500);
      expect(viewer.diagnostics().inlineChanges).toBe(0);
      expect(viewer.counters.readsByReason["push-frame"]).toBeGreaterThan(5);
      expect(relay.crossed.get(nodeId)!.some((frame) => frame.includes('"transcript":{'))).toBe(
        false,
      );
      await expectAuthoritative(leaf, viewer);
    } finally {
      relay.relay.stop();
    }
  });
});

/**
 * A link of `bytesPerSecond` between the gateway and one viewer, on the
 * stack's virtual clock, standing where the socket's own queue is: what the
 * gateway wrote leaves at that rate, until `setRate` changes it for what is
 * written after. Everything above it is the real gateway.
 */
function limitLink(stack: AcceptanceStack, viewer: Viewer, bytesPerSecond: number) {
  const writer = stack.writers.get(viewer)! as {
    writableLength: number;
    write(chunk: string | Buffer, byteLength?: number): boolean;
    drainRate?(): number | null;
  };
  const deliver = writer.write.bind(writer);
  const estimator = new DrainRateEstimator(() => stack.clock.now());
  let rate = bytesPerSecond;
  const queue: Array<{ chunk: string | Buffer; bytes: number; at: number; push: boolean }> = [];
  let queued = 0;
  let written = 0;
  let freeAt = 0;
  let timer: unknown = null;
  const pushFrames: Array<{ behind: number; waitedMs: number }> = [];
  const pump = () => {
    timer = null;
    while (queue.length > 0 && queue[0]!.at <= stack.clock.now()) {
      const { chunk, bytes } = queue.shift()!;
      queued -= bytes;
      deliver(chunk, bytes);
    }
    if (queue.length > 0) timer = stack.clock.setTimeout(pump, queue[0]!.at - stack.clock.now());
  };
  const drainRate = () => estimator.sample(queued > 0, written - queued);
  Object.defineProperty(writer, "writableLength", { get: () => queued });
  writer.drainRate = drainRate;
  writer.write = (chunk, byteLength) => {
    const bytes = byteLength ?? Buffer.byteLength(chunk);
    const now = stack.clock.now();
    drainRate();
    const push = chunk.toString().includes('"event":"push.');
    freeAt = Math.max(freeAt, now) + (bytes / rate) * 1_000;
    if (push) pushFrames.push({ behind: queued, waitedMs: freeAt - now });
    queue.push({ chunk, bytes, at: freeAt, push });
    queued += bytes;
    written += bytes;
    timer ??= stack.clock.setTimeout(pump, freeAt - now);
    return true;
  };
  return {
    pushFrames,
    queued: () => queued,
    drainRate,
    setRate: (next: number) => {
      rate = next;
    },
  };
}

describe("a client's backlog", () => {
  const LINK = 50_000; // 400 kbit/s
  const noise = { blob: "n".repeat(8 * 1024) };

  test("at 400 kbit/s, changes merge and no push frame waits behind more than about a second", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "slow", { inline: true, lean: true });
    const link = limitLink(stack, viewer, LINK);
    // 128 KiB at once, every five seconds: the client falls well behind.
    for (let burst = 0; burst < 4; burst += 1) {
      for (let index = 0; index < 16; index += 1) stack.emitBackendEvent("fixture-noise", noise);
      await streamFor(stack, 5_000);
    }
    await stack.advance(3_000);
    const metrics = stack.push!.metrics();
    expect(metrics.backpressureHolds).toBeGreaterThan(0);
    expect(metrics.changesCoalesced).toBeGreaterThan(10);
    expect(link.pushFrames.length).toBeGreaterThan(20);
    // A second of backlog, plus the frame itself.
    const waits = link.pushFrames.map(({ waitedMs }) => waitedMs);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1_100);
    expect(viewer.diagnostics()).toMatchObject({ seqGaps: 0, resyncs: 0 });
    await expectAuthoritative(stack, viewer);
  });

  test("a link that slowed while it was idle is not trusted with its old, faster limit", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "roaming", { inline: true, lean: true });
    const link = limitLink(stack, viewer, 1_000_000);
    // Half a second of backlog, long enough to measure the fast link.
    for (let index = 0; index < 64; index += 1) stack.emitBackendEvent("fixture-noise", noise);
    await streamFor(stack, 400);
    expect(link.drainRate()).toBeGreaterThan(500_000);
    await streamFor(stack, 2_000);
    expect(link.queued()).toBeLessThan(1_024);

    link.setRate(LINK);
    const before = link.pushFrames.length;
    // About ten seconds of the slow link, all of it under the fast link's limit.
    for (let index = 0; index < 60; index += 1) stack.emitBackendEvent("fixture-noise", noise);
    await streamFor(stack, 14_000);
    const waits = link.pushFrames.slice(before).map(({ waitedMs }) => waitedMs);
    expect(waits.length).toBeGreaterThan(0);
    expect(Math.max(...waits)).toBeLessThanOrEqual(1_100);
    await stack.advance(1_500);
    expect(viewer.diagnostics()).toMatchObject({ seqGaps: 0, resyncs: 0 });
    await expectAuthoritative(stack, viewer);
  });

  test("a state change while the client is behind arrives with the backlog, without a poll", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "slow", { inline: true, lean: true });
    const link = limitLink(stack, viewer, LINK);
    for (let index = 0; index < 32; index += 1) stack.emitBackendEvent("fixture-noise", noise);
    await streamFor(stack, 500);
    // An approval, a question or a turn's end: more text follows it.
    stack.bridge.moveState();
    const marker = 12_000 + stack.bridge.stateRevision;
    await streamFor(stack, 1_000);
    expect(link.queued()).toBeGreaterThan(LINK);
    expect(viewer.stateMarker).not.toBe(marker);
    await streamFor(stack, 6_000);
    expect(viewer.stateMarker).toBe(marker);
    expect(viewer.counters.readsByReason["recovery-poll"]).toBeUndefined();
    expect(viewer.counters.readsByReason.poll).toBeUndefined();
    await stack.advance(1_000);
    await expectAuthoritative(stack, viewer);
  });

  test("a fast client with the same bursts is never resynced and keeps its latency", async () => {
    const stack = await startStack();
    const viewer = await openViewer(stack, "fast", { inline: true, lean: true });
    const link = limitLink(stack, viewer, 12_500_000); // 100 Mbit/s
    for (let burst = 0; burst < 4; burst += 1) {
      // 512 KiB at once: half of the largest limit.
      for (let index = 0; index < 64; index += 1) stack.emitBackendEvent("fixture-noise", noise);
      await streamFor(stack, 2_000);
    }
    await stack.advance(500);
    expect(viewer.diagnostics()).toMatchObject({ seqGaps: 0, resyncs: 0, inlineDiscarded: 0 });
    expect(backgroundReads(viewer)).toBe(0);
    expect(Math.max(...link.pushFrames.map(({ waitedMs }) => waitedMs))).toBeLessThan(100);
    await expectAuthoritative(stack, viewer);
  });
});

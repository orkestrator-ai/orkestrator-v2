import { afterEach, describe, expect, test } from "bun:test";
import {
  TERMINAL_OUTPUT_RECONCILE_PAYLOAD,
  TerminalOutputRouter,
  type TerminalOutputRouterOptions,
  type TerminalOutputStreamHandlers,
} from "../electron/terminal-output-router";

const routers: TerminalOutputRouter[] = [];
afterEach(() => {
  for (const router of routers.splice(0)) router.dispose();
});

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

async function until(predicate: () => boolean, message: string) {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
const frame = (revision: number) => ({ text: `r${revision}`, generation: 1, revision });

function harness(options: Partial<TerminalOutputRouterOptions> = {}) {
  const setOutput: Array<[string, boolean]> = [];
  const delivered: Array<{ event: string; payload: unknown }> = [];
  const streams: Array<{
    events: readonly string[];
    handlers: TerminalOutputStreamHandlers;
    closed: boolean;
  }> = [];
  const router = new TerminalOutputRouter({
    socket: { setOutput: (sessionId, wanted) => void setOutput.push([sessionId, wanted]) },
    openStream: (events, handlers) => {
      const stream = { events, handlers, closed: false };
      streams.push(stream);
      return { close: () => void (stream.closed = true) };
    },
    deliver: (event, payload) => void delivered.push({ event, payload }),
    fallbackDelayMs: 60_000,
    streamReconnectDelayMs: 1,
    ...options,
  });
  routers.push(router);
  const reconciles = (sessionId: string) =>
    delivered.filter(
      ({ event, payload }) =>
        event === `terminal-output-${sessionId}` && payload === TERMINAL_OUTPUT_RECONCILE_PAYLOAD,
    ).length;
  const openStreams = () => streams.filter((stream) => !stream.closed);
  return { router, setOutput, delivered, streams, openStreams, reconciles };
}

async function settled(promise: Promise<void>): Promise<boolean> {
  let done = false;
  void promise.then(() => (done = true));
  await tick();
  return done;
}

describe("TerminalOutputRouter", () => {
  test("a shown terminal's first channel resolves readiness and reconciles an earlier snapshot", async () => {
    const { router, setOutput, delivered, reconciles } = harness();
    router.setSessions(["s"]);
    expect(setOutput).toEqual([["s", true]]);
    const ready = router.ready("s");
    expect(await settled(ready)).toBe(false);
    router.socketRoute("s", "ready", { continuous: false });
    expect(await settled(ready)).toBe(true);
    router.socketOutput("s", frame(1));
    router.socketOutput("other", frame(1));
    expect(delivered).toEqual([
      { event: "terminal-output-s", payload: TERMINAL_OUTPUT_RECONCILE_PAYLOAD },
      { event: "terminal-output-s", payload: frame(1) },
    ]);
    expect(reconciles("s")).toBe(1);
  });

  test("a channel that comes back asks for a reconcile only when output may have been missed", () => {
    const { router, reconciles } = harness();
    router.setSessions(["s"]);
    router.socketRoute("s", "ready");
    router.socketRoute("s", "lost");
    router.socketRoute("s", "ready", { continuous: true });
    expect(reconciles("s")).toBe(1);
    router.socketRoute("s", "lost");
    router.socketRoute("s", "ready", { continuous: false });
    expect(reconciles("s")).toBe(2);
    expect(router.getStats()).toMatchObject({ onSocket: 1, reconciles: 2 });
  });

  test("a terminal the socket cannot carry moves to a stream of just the terminals it carries", async () => {
    const { router, delivered, openStreams, reconciles } = harness();
    router.setSessions(["a", "b"]);
    router.socketRoute("a", "ready");
    router.socketRoute("b", "unavailable");
    await tick();
    expect(openStreams().map((stream) => stream.events)).toEqual([["terminal-output-b"]]);
    const ready = router.ready("b");
    expect(await settled(ready)).toBe(false);
    openStreams()[0]!.handlers.onOpen();
    expect(await settled(ready)).toBe(true);
    expect(reconciles("b")).toBe(1);

    delivered.length = 0;
    openStreams()[0]!.handlers.onEvent("terminal-output-b", frame(1));
    // A late frame for a terminal on its socket channel is not taken from the stream.
    openStreams()[0]!.handlers.onEvent("terminal-output-a", frame(9));
    expect(delivered).toEqual([{ event: "terminal-output-b", payload: frame(1) }]);

    // The socket channel comes back: the stream lets it go, and the renderer reconciles.
    router.socketRoute("b", "ready", { continuous: true });
    await tick();
    expect(openStreams()).toEqual([]);
    expect(reconciles("b")).toBe(1);
  });

  test("a channel not back within the fallback delay is carried by the stream", async () => {
    const { router, openStreams, reconciles } = harness({ fallbackDelayMs: 5 });
    router.setSessions(["s"]);
    router.socketRoute("s", "ready");
    router.socketRoute("s", "lost");
    await until(() => openStreams().length === 1, "The stream did not take the terminal");
    expect(openStreams().map((stream) => stream.events)).toEqual([["terminal-output-s"]]);
    openStreams()[0]!.handlers.onOpen();
    // Output was lost between the channel and the stream.
    expect(reconciles("s")).toBe(2);
  });

  test("a stream that drops reconnects and every terminal on it reconciles", async () => {
    const { router, streams, openStreams, reconciles } = harness();
    router.setSessions(["s"]);
    router.socketRoute("s", "unavailable");
    await tick();
    openStreams()[0]!.handlers.onOpen();
    expect(reconciles("s")).toBe(1);
    openStreams()[0]!.handlers.onError();
    expect(openStreams()).toEqual([]);
    await until(() => streams.length === 2, "The stream did not reconnect");
    openStreams()[0]!.handlers.onOpen();
    expect(reconciles("s")).toBe(2);
  });

  test("a terminal no longer shown stops its channel and resolves its readiness", async () => {
    const { router, setOutput, openStreams } = harness();
    router.setSessions(["s", "t"]);
    router.socketRoute("t", "unavailable");
    await tick();
    const ready = router.ready("s");
    router.setSessions([]);
    expect(await settled(ready)).toBe(true);
    expect(setOutput).toEqual([
      ["s", true],
      ["t", true],
      ["s", false],
      ["t", false],
    ]);
    await tick();
    expect(openStreams()).toEqual([]);
    expect(router.getStats().sessions).toBe(0);
  });

  test("suspend drops the stream and resume reopens it", async () => {
    const { router, openStreams } = harness();
    router.setSessions(["s"]);
    router.socketRoute("s", "unavailable");
    await tick();
    router.suspend();
    expect(openStreams()).toEqual([]);
    router.resume();
    await tick();
    expect(openStreams().map((stream) => stream.events)).toEqual([["terminal-output-s"]]);
  });

  test("caps the terminals one client routes", () => {
    const { router, setOutput } = harness({ maxSessions: 2 });
    router.setSessions(["a", "b", "c"]);
    expect(setOutput.map(([sessionId]) => sessionId)).toEqual(["a", "b"]);
  });
});

/** A leaf that names its stream and answers filter changes as the test says. */
function updatingHarness(options: Partial<TerminalOutputRouterOptions> = {}) {
  const updates: Array<{
    streamId: string;
    revision: number;
    events: readonly string[];
    signal: AbortSignal;
    answer: (result: { status: "applied" | "stale" } | null) => void;
  }> = [];
  const h = harness({
    updateStream: (streamId, revision, events, signal) =>
      new Promise((resolve) => {
        updates.push({ streamId, revision, events, signal, answer: resolve });
      }),
    ...options,
  });
  /** Opens the stream carrying `sessionId` and has the leaf name it. */
  const openNamed = async (sessionId: string, streamId = "stream-1") => {
    h.router.setSessions([sessionId]);
    h.router.socketRoute(sessionId, "unavailable");
    await tick();
    const stream = h.openStreams()[0]!;
    stream.handlers.onOpen();
    stream.handlers.onEvent("gateway.terminal-stream", { streamId });
    await tick();
    return stream;
  };
  return { ...h, updates, openNamed };
}

describe("TerminalOutputRouter: changing the stream's filter in place (efficiency item 2011)", () => {
  test("a terminal added to a named stream widens it in place; the others neither reopen nor reconcile", async () => {
    const h = updatingHarness();
    const stream = await h.openNamed("a");
    expect(h.reconciles("a")).toBe(1);

    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    expect(
      h.updates.map(({ streamId, revision, events }) => ({ streamId, revision, events })),
    ).toEqual([
      { streamId: "stream-1", revision: 1, events: ["terminal-output-a", "terminal-output-b"] },
    ]);
    const ready = h.router.ready("b");
    expect(await settled(ready)).toBe(false);

    h.updates[0]!.answer({ status: "applied" });
    await tick();
    expect(await settled(ready)).toBe(true);
    expect(h.reconciles("b")).toBe(1);
    expect(h.reconciles("a")).toBe(1);
    expect(h.openStreams()).toEqual([stream]);
    expect(h.router.getStats()).toMatchObject({ streamOpens: 1, filterUpdates: 1, onStream: 2 });

    h.delivered.length = 0;
    stream.handlers.onEvent("terminal-output-b", frame(1));
    expect(h.delivered).toEqual([{ event: "terminal-output-b", payload: frame(1) }]);
  });

  test("a terminal back on its socket narrows the stream in place", async () => {
    const h = updatingHarness();
    const stream = await h.openNamed("a");
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    h.updates[0]!.answer({ status: "applied" });
    await tick();

    h.router.socketRoute("b", "ready", { continuous: true });
    await tick();
    expect(h.updates[1]).toMatchObject({ revision: 2, events: ["terminal-output-a"] });
    h.updates[1]!.answer({ status: "applied" });
    await tick();
    expect(h.openStreams()).toEqual([stream]);
    expect(h.reconciles("a")).toBe(1);
  });

  test("a terminal returning from a lost socket reconciles when its existing filter is acknowledged", async () => {
    const h = updatingHarness();
    const stream = await h.openNamed("a");
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    expect(h.updates).toHaveLength(1);

    h.router.socketRoute("a", "ready", { continuous: true });
    h.router.socketRoute("a", "lost");
    const beforeFallback = h.reconciles("a");
    stream.handlers.onEvent("terminal-output-a", frame(1));
    expect(
      h.delivered.some(({ payload }) => (payload as { revision?: number }).revision === 1),
    ).toBe(false);
    h.router.socketRoute("a", "unavailable");
    expect(h.reconciles("a")).toBe(beforeFallback);

    h.updates[0]!.answer({ status: "applied" });
    await tick();
    expect(h.reconciles("a")).toBe(beforeFallback + 1);
    expect(h.reconciles("b")).toBe(1);
    expect(h.openStreams()).toEqual([stream]);
    expect(h.updates).toHaveLength(1);
  });

  test("a change made while one is in flight is sent after its answer, at the next revision", async () => {
    const h = updatingHarness();
    await h.openNamed("a");
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    h.router.setSessions(["a", "b", "c"]);
    h.router.socketRoute("c", "unavailable");
    await tick();
    expect(h.updates).toHaveLength(1);
    h.updates[0]!.answer({ status: "applied" });
    await tick();
    expect(h.updates[1]).toMatchObject({
      revision: 2,
      events: ["terminal-output-a", "terminal-output-b", "terminal-output-c"],
    });
  });

  test.each([
    ["stale", { status: "stale" } as const],
    ["refused", { status: "refused", reason: "unknown-stream" } as never],
    ["failed", null],
  ])("a %s change reopens the stream with the new filter", async (_name, answer) => {
    const h = updatingHarness();
    const stream = await h.openNamed("a");
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    h.updates[0]!.answer(answer);
    await until(() => h.openStreams().length === 1 && h.openStreams()[0] !== stream, "No reopen");
    expect(stream.closed).toBe(true);
    expect(h.openStreams()[0]!.events).toEqual(["terminal-output-a", "terminal-output-b"]);
    h.openStreams()[0]!.handlers.onOpen();
    // The replacement's open reconciles every terminal it carries.
    expect(h.reconciles("a")).toBe(2);
    expect(h.reconciles("b")).toBe(1);
  });

  test("an unanswered change is abandoned at its deadline and the stream reopened", async () => {
    const h = updatingHarness({ filterUpdateTimeoutMs: 5 });
    const stream = await h.openNamed("a");
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    await until(() => stream.closed, "The unanswered change did not close the stream");
    expect(h.updates[0]!.signal.aborted).toBe(true);
    await until(() => h.openStreams().length === 1, "The stream did not reopen");
    // A late answer for the closed stream changes nothing.
    h.updates[0]!.answer({ status: "applied" });
    await tick();
    expect(h.router.getStats().filterUpdates).toBe(0);
  });

  test("a stream with no id (an older leaf) is reopened once the id window has passed", async () => {
    let now = 1_000;
    const h = updatingHarness({ now: () => now, streamIdentityWaitMs: 1_000 });
    h.router.setSessions(["a"]);
    h.router.socketRoute("a", "unavailable");
    await tick();
    const first = h.openStreams()[0]!;
    first.handlers.onOpen();
    now += 1_000;
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    expect(h.updates).toEqual([]);
    expect(first.closed).toBe(true);
    expect(h.openStreams().map((stream) => stream.events)).toEqual([
      ["terminal-output-a", "terminal-output-b"],
    ]);
  });

  test("a change soon after the open waits for the id, then applies in place", async () => {
    const h = updatingHarness({ streamIdentityWaitMs: 60_000 });
    h.router.setSessions(["a"]);
    h.router.socketRoute("a", "unavailable");
    await tick();
    const stream = h.openStreams()[0]!;
    stream.handlers.onOpen();
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    expect(h.updates).toEqual([]);
    expect(stream.closed).toBe(false);
    stream.handlers.onEvent("gateway.terminal-stream", { streamId: "late-id" });
    await tick();
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]!.streamId).toBe("late-id");
  });

  test("the id wait ends without an id and the stream is reopened", async () => {
    const h = updatingHarness({ streamIdentityWaitMs: 5 });
    h.router.setSessions(["a"]);
    h.router.socketRoute("a", "unavailable");
    await tick();
    const stream = h.openStreams()[0]!;
    stream.handlers.onOpen();
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await until(() => stream.closed, "The stream was not reopened after the id window");
    expect(h.updates).toEqual([]);
  });

  test("without updateStream the router ignores a stream id and reopens, as before", async () => {
    const h = harness();
    h.router.setSessions(["a"]);
    h.router.socketRoute("a", "unavailable");
    await tick();
    const stream = h.openStreams()[0]!;
    stream.handlers.onOpen();
    stream.handlers.onEvent("gateway.terminal-stream", { streamId: "stream-1" });
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    expect(stream.closed).toBe(true);
    expect(h.router.getStats()).toMatchObject({ streamOpens: 2, filterUpdates: 0 });
  });

  test("the last terminal leaving closes the stream and cancels a change in flight", async () => {
    const h = updatingHarness();
    const stream = await h.openNamed("a");
    h.router.setSessions(["a", "b"]);
    h.router.socketRoute("b", "unavailable");
    await tick();
    h.router.setSessions([]);
    await tick();
    expect(stream.closed).toBe(true);
    expect(h.updates[0]!.signal.aborted).toBe(true);
  });
});

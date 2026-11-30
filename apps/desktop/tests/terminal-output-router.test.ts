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

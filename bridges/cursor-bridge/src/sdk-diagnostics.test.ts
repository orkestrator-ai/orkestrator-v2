import { bridgeDiagnosticPayloads } from "@orkestrator/protocol/testing/bridge-diagnostic-lines";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import * as sdk from "@cursor/sdk";
import {
  CursorSdkDiagnostics,
  instrumentSdk,
  resetSdkDiagnosticsForTests,
  type SdkDiagnosticSeam,
} from "./sdk-diagnostics.js";
import { CursorRunDiagnostics } from "./run-diagnostics.js";
import { newSessionState } from "./agent-session.js";
import { dispatchPrompt } from "./prompt.js";
import type { SDKAgent } from "@cursor/sdk";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function harness(id = "session-private") {
  let now = 1000;
  const lines: string[] = [];
  const scope = new CursorSdkDiagnostics(
    id,
    () => now,
    ({ payload }) => lines.push(payload),
  );
  return {
    scope,
    lines,
    advance: (ms: number) => {
      now += ms;
    },
    snapshot: () => {
      scope.report("heartbeat");
      return JSON.parse(lines.at(-1)!);
    },
  };
}

const READ_REQUEST = { execId: "exec-read", message: { case: "readArgs" } };
/** A re-issued call a resume answers without `handle` (replay or follow). */
const REPLAYED_REQUEST = { id: 7, message: { case: "readArgs", value: { toolCallId: "call-1" } } };

/**
 * The least of the SDK's execution context its controller reads: keys carry
 * their own default, the logger's backend is silenced, `run`'s span is a
 * no-op, and since 1.5.4 `run` reads `canceled`/`signal` and `execute`
 * derives cancellable children.
 */
function vendorExecContext() {
  // An OpenTelemetry span that records nothing; `run` opens a child of it.
  const span = {
    end() {},
    isRecording: () => false,
    recordException() {},
    spanContext: () => ({ traceId: "0".repeat(32), spanId: "0".repeat(16), traceFlags: 0 }),
    setAttribute: () => span,
    setAttributes: () => span,
    setStatus: () => span,
    addEvent: () => span,
  };
  return {
    canceled: false,
    signal: new AbortController().signal,
    get(key?: { symbol?: symbol; defaultValue?: unknown }) {
      const name = key?.symbol?.description;
      if (name === "loggerBackend") return { log() {} };
      if (name === "otel.span") return span;
      return key?.defaultValue;
    },
    withCancel() {
      return [this, () => {}];
    },
    withUnlinkableCancel() {
      return [this, () => {}, () => {}];
    },
    set() {
      return this;
    },
    delete() {
      return this;
    },
    with() {
      return this;
    },
    withName() {
      return this;
    },
  };
}

afterAll(() => {
  resetSdkDiagnosticsForTests();
});

describe("Cursor SDK boundary diagnostics", () => {
  test("the pinned Bun export exposes the actual detector and execution controller", () => {
    const hook = Reflect.get(sdk, "__orkestratorDiagnosticsV1");
    expect(typeof hook).toBe("function");
    hook((seam: SdkDiagnosticSeam) => {
      const detector = seam.stallDetectorPrototype;
      for (const name of [
        "startTimer",
        "trackActivity",
        "onServerSentHeartbeat",
        "onClientSentHeartbeat",
        "setPaused",
      ])
        expect(typeof Reflect.get(detector, name)).toBe("function");
      expect(typeof seam.execControllerPrototype.run).toBe("function");
      // Fail on a changed vendor controller: response-ready relies on the SDK
      // awaiting each write before it advances the executor iterator. Since
      // 1.4.1 `run` hands each exec to `execute`; since 1.5.4 `execute`
      // dispatches four ways (replay, follow, recorded, unrecorded), and only
      // the last two call `controlledExecManager.handle`. It reads that field
      // when `run` calls it, so the facade the hook installs for the duration
      // of `run` still covers both. The tests below drive each path.
      const run = seam.execControllerPrototype.run.toString();
      expect(run).toContain("this.execute(");
      const source = String(Reflect.get(seam.execControllerPrototype, "execute"));
      expect(source).toContain('kind==="replay"');
      expect(source).toContain('kind==="follow"');
      expect(source).toContain("this.runRecorded(");
      expect(source).toContain("this.runUnrecorded(");
      expect(source.split("this.controlledExecManager.handle(")).toHaveLength(3);
      for (const name of ["runRecorded", "runUnrecorded"])
        expect(typeof Reflect.get(seam.execControllerPrototype, name)).toBe("function");
    });
  });

  describe("the pinned execution controller awaits each response write", () => {
    type Controller = {
      serverStream: AsyncIterable<unknown>;
      clientStream: { write: (value: unknown) => Promise<void> };
      controlledExecManager: {
        handleControlMessage: () => void;
        handle: (ctx: unknown, request: unknown) => AsyncIterable<unknown>;
      };
      ranToolCalls?: unknown;
      followed: Map<unknown, unknown>;
      run: (ctx: unknown) => Promise<void>;
      execute: (ctx: unknown, request: unknown, signal: AbortSignal) => Promise<void>;
      runUnrecorded: (source: AsyncIterable<unknown>, signal: AbortSignal) => Promise<boolean>;
      runRecorded: (
        source: AsyncIterable<unknown>,
        recorder: unknown,
        cancel: () => void,
        signal: AbortSignal,
      ) => Promise<void>;
    };
    const RESPONSES = ["first", "second", "third"];
    const settle = async () => {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
    };

    /** A real controller whose writes block until the test releases them. */
    function blockedController() {
      let controller!: Controller;
      Reflect.get(
        sdk,
        "__orkestratorDiagnosticsV1",
      )((seam: SdkDiagnosticSeam) => {
        controller = Object.create(seam.execControllerPrototype) as Controller;
      });
      const writes: unknown[] = [];
      const gates: Array<ReturnType<typeof deferred>> = [];
      controller.followed = new Map();
      controller.clientStream = {
        write: (value) => {
          writes.push(value);
          const gate = deferred();
          gates.push(gate);
          return gate.promise;
        },
      };
      return { controller, writes, gates };
    }

    /** Responses that count how often the SDK asked for the next one. */
    function countedResponses() {
      let pulls = 0;
      const iterator: AsyncIterableIterator<unknown> = {
        [Symbol.asyncIterator]() {
          return iterator;
        },
        async next() {
          pulls++;
          return pulls <= RESPONSES.length
            ? { done: false, value: RESPONSES[pulls - 1] }
            : { done: true, value: undefined };
        },
        async return() {
          return { done: true, value: undefined };
        },
      };
      return { iterator, pulls: () => pulls };
    }

    /** Releases each write in turn, asserting nothing advanced meanwhile. */
    async function expectEachWriteAwaited(
      done: Promise<unknown>,
      writes: unknown[],
      gates: Array<ReturnType<typeof deferred>>,
      pulls?: () => number,
    ) {
      let settled = false;
      const markSettled = () => {
        settled = true;
      };
      void done.then(markSettled, markSettled);
      for (let index = 0; index < RESPONSES.length; index++) {
        await settle();
        expect(writes).toEqual(RESPONSES.slice(0, index + 1));
        if (pulls) expect(pulls()).toBe(index + 1);
        expect(settled).toBe(false);
        gates[index]!.resolve();
      }
    }

    test("the unrecorded path", async () => {
      const { controller, writes, gates } = blockedController();
      const { iterator, pulls } = countedResponses();
      const done = controller.runUnrecorded(iterator, new AbortController().signal);
      await expectEachWriteAwaited(done, writes, gates, pulls);
      expect(await done).toBe(true);
      expect(pulls()).toBe(RESPONSES.length + 1);
    });

    test("the recorded path (the default for local runs)", async () => {
      const { controller, writes, gates } = blockedController();
      const { iterator, pulls } = countedResponses();
      const recorded: unknown[] = [];
      let ended = false;
      const recorder = {
        message: (value: unknown) => recorded.push(value),
        cancelWith: () => {},
        ended: () => {
          ended = true;
        },
      };
      const done = controller.runRecorded(
        iterator,
        recorder,
        () => {},
        new AbortController().signal,
      );
      await expectEachWriteAwaited(done, writes, gates, pulls);
      await done;
      expect(recorded).toEqual(RESPONSES);
      expect(ended).toBe(true);
    });

    test.each(["rejected write", "transport abort"] as const)(
      "the recorded path drains after a %s",
      async (failure) => {
        const h = harness();
        const { controller, writes, gates } = blockedController();
        const { iterator, pulls } = countedResponses();
        const writeStarted = deferred();
        const serverEnded = deferred();
        const drained = deferred();
        const recorded: unknown[] = [];
        const { write } = controller.clientStream;
        controller.clientStream.write = (value) => {
          const pending = write(value);
          writeStarted.resolve();
          return pending;
        };
        controller.serverStream = (async function* () {
          yield READ_REQUEST;
          await serverEnded.promise;
        })();
        controller.controlledExecManager = {
          handleControlMessage() {},
          handle: () => iterator,
        };
        controller.ranToolCalls = {
          answer: () => undefined,
          record: () => ({
            message: (value: unknown) => recorded.push(value),
            cancelWith() {},
            ended: drained.resolve,
          }),
        };
        const error = new Error("test transport write failed");
        const done = h.scope.follow(() => controller.run(vendorExecContext()));
        try {
          await Promise.race([writeStarted.promise, done]);
          expect(writes).toEqual(["first"]);
          expect(recorded).toEqual(["first"]);
          expect(h.snapshot()).toMatchObject({
            coverage: "installed",
            pendingExecutions: [{ stage: "response-ready", responses: 1 }],
          });

          if (failure === "rejected write") {
            gates[0]!.reject(error);
            await drained.promise;
            serverEnded.resolve();
            await expect(done).rejects.toBe(error);
          } else {
            serverEnded.resolve();
            await done;
            gates[0]!.resolve();
            await drained.promise;
          }

          expect(writes).toEqual(["first"]);
          expect(recorded).toEqual(RESPONSES);
          expect(pulls()).toBe(RESPONSES.length + 1);
          expect(h.snapshot()).toMatchObject({
            executionsCompleted: 1,
            executionsFailed: 0,
            pendingExecutionCount: 0,
            recentExecutions: [{ stage: "completed", responses: RESPONSES.length }],
          });
        } finally {
          serverEnded.resolve();
          for (const gate of gates) gate.resolve();
          h.scope.close();
        }
      },
    );

    test("a resume's replay of a call an earlier attempt ran", async () => {
      const { controller, writes, gates } = blockedController();
      controller.ranToolCalls = { answer: () => ({ kind: "replay", messages: RESPONSES }) };
      const done = controller.execute(
        vendorExecContext(),
        REPLAYED_REQUEST,
        new AbortController().signal,
      );
      await expectEachWriteAwaited(done, writes, gates);
      await done;
    });

    test("a resume following an earlier attempt's run of a call", async () => {
      const { controller, writes, gates } = blockedController();
      const results: unknown[] = [];
      controller.ranToolCalls = {
        answer: () => ({
          kind: "follow",
          cancel: () => {},
          // The SDK's own follower awaits what it is handed (checked below).
          follow: async (write: (message: unknown) => Promise<void>) => {
            for (const message of RESPONSES) results.push(await write(message));
          },
        }),
      };
      const done = controller.execute(
        vendorExecContext(),
        REPLAYED_REQUEST,
        new AbortController().signal,
      );
      await expectEachWriteAwaited(done, writes, gates);
      await done;
      expect(results).toHaveLength(RESPONSES.length);
      expect(controller.followed.size).toBe(0);

      // The follower is module-private, so read it from the pinned bundle: the
      // writer `execute` hands it must be awaited before the next message.
      const bundle = await Bun.file(new URL(import.meta.resolve("@cursor/sdk"))).text();
      const follow =
        /kind:"follow",follow:\(([\w$]+),([\w$]+)\)=>([\w$]+)\([\w$]+,[\w$.]+,\1,\2\)/.exec(bundle);
      expect(follow).not.toBeNull();
      const name = follow![3]!.replace(/\$/g, "\\$");
      const follower = new RegExp(
        `async function ${name}\\(([\\w$]+),([\\w$]+),([\\w$]+),([\\w$]+)\\)\\{[^]*?\\}finally\\{`,
      ).exec(bundle);
      expect(follower).not.toBeNull();
      const writer = follower![3]!.replace(/\$/g, "\\$");
      expect(follower![0]).toMatch(
        new RegExp(
          `for\\(let ([\\w$]+)=([\\w$]+)\\.shift\\(\\);[^{]*\\{if\\([\\w$]+\\.aborted\\)return;await ${writer}\\(`,
        ),
      );
    });
  });

  test("distinguishes upstream silence, heartbeat-only traffic and stalled handlers", () => {
    const h = harness();
    const detector = {
      lastActivityTime: 1000,
      lastMeaningfulActivityTime: 1000,
      lastServerSentHeartbeatAt: 1000,
      lastClientSentHeartbeatAt: 1000,
      lastInboundMessage: { messageType: "execServerMessage" },
      handlerTracker: {
        handlers: new Map([
          ["execHandler", { state: "started", startedAt: 1000 }],
          [
            "checkpointController",
            { state: "errored", startedAt: 1000, endedAt: 1200, error: "SECRET" },
          ],
        ]),
      },
    };
    h.scope.transport(detector);
    h.scope.transportActivity(detector, "inbound_message", "execServerMessage:readArgs");
    h.advance(60_000);
    expect(h.snapshot().transports[0]).toMatchObject({
      lastInboundAgoMs: 60_000,
      serverHeartbeatAgoMs: 60_000,
      handlers: [
        { name: "execHandler", state: "started", durationMs: 60_000 },
        { name: "checkpointController", state: "errored", durationMs: 200 },
      ],
    });
    detector.lastActivityTime = detector.lastServerSentHeartbeatAt = 61_000;
    h.scope.transportActivity(detector, "inbound_message", "heartbeat");
    expect(h.snapshot().transports[0]).toMatchObject({
      lastInboundAgoMs: 0,
      serverHeartbeatAgoMs: 0,
      lastMeaningfulAgoMs: 60_000,
    });
    expect(h.lines.join("")).not.toContain("SECRET");
    h.scope.close();
  });

  test("a transport already running when the seam installs is adopted at its next frame", async () => {
    const lines: string[] = [];
    const scope = new CursorSdkDiagnostics(
      "session-1",
      () => 1_000,
      ({ payload }) => lines.push(payload),
    );
    const prototype = { startTimer() {}, trackActivity() {} };
    const detector = Object.create(prototype) as typeof prototype;
    detector.startTimer();
    const restore = instrumentSdk({
      stallDetectorPrototype: prototype,
      execControllerPrototype: { run() {} },
    });
    try {
      // Outside the turn's scope nothing can say whose transport this is.
      detector.trackActivity("inbound_message", "heartbeat");
      scope.report("heartbeat");
      expect(JSON.parse(lines[0]!).transports).toEqual([]);

      await scope.follow(async () => {
        detector.trackActivity("inbound_message", "heartbeat");
      });
      scope.report("heartbeat");
      const snapshot = JSON.parse(lines[1]!);
      expect(snapshot.transports[0]).toMatchObject({ inboundCount: 1, heartbeatCount: 1 });
    } finally {
      restore();
      scope.close();
    }
  });

  test("dispatch reaches the real patched detector and correlates it with the bridge run", async () => {
    const previous = process.env.ORKESTRATOR_BRIDGE_DEBUG;
    const lines: string[] = [];
    // Production deliberately observes transports through WeakRef. This test
    // asserts their live counters, so retain its synthetic detector until the
    // final snapshot instead of making the assertion depend on aggregate GC.
    let retainedDetector: object | undefined;
    const log = spyOn(console, "info").mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      process.env.ORKESTRATOR_BRIDGE_DEBUG = "1";
      const state = newSessionState();
      state.status = "running";
      const agent = {
        send: async () => {
          Reflect.get(
            sdk,
            "__orkestratorDiagnosticsV1",
          )((seam: SdkDiagnosticSeam) => {
            // Exercise the vendor's real methods without a server or timers.
            const detector = Object.assign(Object.create(seam.stallDetectorPrototype), {
              disposed: true,
              activityHistory: [],
            });
            retainedDetector = detector;
            detector.startTimer();
            detector.trackActivity("inbound_message", "execServerMessage:readArgs");
            detector.onServerSentHeartbeat();
            detector.trackActivity("inbound_message", "heartbeat");
          });
          return {
            id: "private-run-id",
            onDidChangeStatus: () => () => {},
            wait: async () => ({ status: "finished" }),
            async *stream() {},
            cancel: async () => {},
          };
        },
      } as unknown as SDKAgent;
      await (
        await dispatchPrompt(state, agent, { prompt: "private", images: [] })
      ).completion;
      expect(retainedDetector).toBeDefined();
      const records = bridgeDiagnosticPayloads(lines);
      const sdkRecord = records.findLast((r) => r.event === "sdk-snapshot");
      const bridgeRecord = records.findLast((r) => r.event === "closed");
      expect(sdkRecord).toMatchObject({
        coverage: "installed",
        transportCount: 1,
        session: bridgeRecord.session,
        run: bridgeRecord.run,
        transports: [{ inboundCount: 2, heartbeatCount: 1, lastInbound: "heartbeat" }],
      });
      expect(lines.join("")).not.toContain("private");
    } finally {
      log.mockRestore();
      if (previous === undefined) delete process.env.ORKESTRATOR_BRIDGE_DEBUG;
      else process.env.ORKESTRATOR_BRIDGE_DEBUG = previous;
    }
  });

  test("tracks a real iterator through execution, blocked response write and completion", async () => {
    const h = harness();
    const result = { privateContents: "SECRET" };
    const toolReady = deferred();
    const wroteResult = deferred();
    const responseReady = deferred();
    let finalized = false;
    class Controller {
      controlledExecManager = {
        handleControlMessage() {},
        async *handle(_ctx: unknown, request: unknown) {
          expect(request).toEqual(READ_REQUEST);
          try {
            await toolReady.promise;
            yield result;
          } finally {
            finalized = true;
          }
        },
      };
      async run() {
        for await (const response of this.controlledExecManager.handle({}, READ_REQUEST)) {
          expect(response).toBe(result);
          responseReady.resolve();
          await wroteResult.promise;
        }
      }
    }
    const restore = instrumentSdk({
      stallDetectorPrototype: { startTimer() {}, trackActivity() {} },
      execControllerPrototype: Controller.prototype,
    });
    try {
      const completion = h.scope.follow(() => new Controller().run());
      expect(h.snapshot()).toMatchObject({
        pendingExecutionCount: 1,
        pendingExecutions: [{ stage: "executing", responses: 0 }],
      });
      toolReady.resolve();
      await responseReady.promise;
      h.advance(60000);
      expect(h.snapshot().pendingExecutions[0]).toMatchObject({
        stage: "response-ready",
        stageAgeMs: 60000,
        responses: 1,
      });
      wroteResult.resolve();
      await completion;
      expect(finalized).toBe(true);
      expect(h.snapshot()).toMatchObject({
        executionsCompleted: 1,
        pendingExecutionCount: 0,
        recentExecutions: [
          { stage: "completed", kind: "readArgs", id: expect.stringMatching(/^[0-9a-f]{16}$/) },
        ],
      });
      expect(h.lines.join("")).not.toContain("SECRET");
    } finally {
      toolReady.resolve();
      wroteResult.resolve();
      restore();
      h.scope.close();
    }
  });

  test("preserves failures and iterator cancellation, isolates concurrent turns", async () => {
    const a = harness("a");
    const b = harness("b");
    const error = new Error("SECRET failure");
    let cleanup = 0;
    class Controller {
      controlledExecManager = {
        handleControlMessage() {},
        async *handle(_ctx: unknown, request: unknown) {
          expect(request).toEqual(READ_REQUEST);
          try {
            yield 42;
            throw error;
          } finally {
            cleanup++;
          }
        },
      };
      async run(cancel: unknown) {
        for await (const value of this.controlledExecManager.handle({}, READ_REQUEST)) {
          if (cancel) break;
          expect(value).toBe(42);
        }
      }
    }
    const restore = instrumentSdk({
      stallDetectorPrototype: { startTimer() {}, trackActivity() {} },
      execControllerPrototype: Controller.prototype,
    });
    try {
      await Promise.all([
        expect(a.scope.follow(() => new Controller().run(false))).rejects.toBe(error),
        b.scope.follow(() => new Controller().run(true)),
      ]);
      expect(a.snapshot()).toMatchObject({
        executionsFailed: 1,
        recentExecutions: [{ stage: "failed" }],
      });
      expect(b.snapshot()).toMatchObject({
        executionsFailed: 0,
        recentExecutions: [{ stage: "closed" }],
      });
      expect(cleanup).toBe(2);
      expect(a.lines.join("") + b.lines.join("")).not.toContain("SECRET");
    } finally {
      restore();
      a.scope.close();
      b.scope.close();
    }
  });

  test("bounds hostile metadata and releases observation at turn closure", () => {
    const h = harness();
    const secret = "SECRET credential /private/path prompt text";
    const updates = [];
    for (let i = 0; i < 300; i++) {
      h.scope.transport({ lastInboundMessage: { messageType: secret }, ctx: { secret } });
      updates.push(
        h.scope.execution({ execId: secret + i, message: { case: secret, value: { secret } } }),
      );
    }
    expect(h.snapshot()).toMatchObject({
      pendingExecutionCount: 128,
      droppedExecutions: 172,
      transportCount: 16,
      droppedTransports: 284,
    });
    expect(h.snapshot().pendingExecutions).toHaveLength(8);
    for (const update of updates) update("completed");
    expect(h.snapshot().recentExecutions).toHaveLength(8);
    expect(h.lines.join("")).not.toContain(secret);
    for (const line of h.lines) expect(Buffer.byteLength(line)).toBeLessThan(8300);
    h.scope.close();
    const count = h.lines.length;
    h.scope.execution({});
    h.scope.report("heartbeat");
    expect(h.lines.length).toBe(count);
  });

  test("silent background turns emit SDK snapshots on the existing timer", async () => {
    const lines: string[] = [];
    const diagnostic = new CursorRunDiagnostics(
      newSessionState(),
      Date.now,
      ({ payload }) => lines.push(payload),
      5,
    );
    try {
      const deadline = Date.now() + 1000;
      while (!lines.some((line) => line.includes('"boundary":"heartbeat"'))) {
        if (Date.now() > deadline) throw new Error("Missing background SDK snapshot");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      diagnostic.close();
      const count = lines.length;
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(lines.length).toBe(count);
    } finally {
      diagnostic.close();
    }
  });

  test("sink failures never escape diagnostic callbacks", () => {
    const scope = new CursorSdkDiagnostics("session", Date.now, () => {
      throw new Error("unavailable");
    });
    expect(() => scope.report("heartbeat")).not.toThrow();
    scope.close();
  });

  test("dispatch follows a real patched ExecController.run and records the request", async () => {
    const previous = process.env.ORKESTRATOR_BRIDGE_DEBUG;
    const lines: string[] = [];
    const log = spyOn(console, "info").mockImplementation((line) => {
      lines.push(String(line));
    });
    try {
      process.env.ORKESTRATOR_BRIDGE_DEBUG = "1";
      const state = newSessionState();
      state.status = "running";
      const writes: unknown[] = [];
      const written = deferred();
      const agent = {
        send: async () => {
          const hook = Reflect.get(sdk, "__orkestratorDiagnosticsV1") as (
            install: (seam: SdkDiagnosticSeam) => unknown,
          ) => unknown;
          expect(typeof hook).toBe("function");
          await Promise.resolve(
            hook((seam) => {
              const detector = Object.assign(Object.create(seam.stallDetectorPrototype), {
                disposed: true,
                activityHistory: [],
              });
              detector.startTimer();
              detector.trackActivity("inbound_message", "execServerMessage:readArgs");
              const controller = Object.create(seam.execControllerPrototype) as {
                serverStream: AsyncIterable<unknown>;
                clientStream: { write: (value: unknown) => Promise<void> };
                controlledExecManager: {
                  handleControlMessage: (...input: unknown[]) => void;
                  handle: (ctx: unknown, request: unknown) => AsyncIterable<unknown>;
                };
                run: (ctx: unknown) => Promise<void>;
              };
              // Since 1.5.4 `run` aborts its pending execs once the server
              // stream ends, so it stays open until the response is written.
              controller.serverStream = (async function* () {
                yield READ_REQUEST;
                await written.promise;
              })();
              controller.clientStream = {
                write: async (value) => {
                  writes.push(value);
                  written.resolve();
                },
              };
              controller.controlledExecManager = {
                handleControlMessage() {},
                async *handle(_ctx, request) {
                  expect(request).toEqual(READ_REQUEST);
                  yield { ok: true };
                },
              };
              return controller.run(vendorExecContext());
            }),
          );
          return {
            id: "private-run-id",
            onDidChangeStatus: () => () => {},
            wait: async () => ({ status: "finished" }),
            async *stream() {},
            cancel: async () => {},
          };
        },
      } as unknown as SDKAgent;
      await (
        await dispatchPrompt(state, agent, { prompt: "private", images: [] })
      ).completion;
      expect(writes).toEqual([{ ok: true }]);
      const records = bridgeDiagnosticPayloads(lines);
      const sdkRecord = records.findLast((r) => r.event === "sdk-snapshot");
      expect(sdkRecord).toMatchObject({
        coverage: "installed",
        transportCount: 1,
        executionsCompleted: 1,
        recentExecutions: [
          { kind: "readArgs", stage: "completed", id: expect.stringMatching(/^[0-9a-f]{16}$/) },
        ],
      });
      expect(lines.join("")).not.toContain("private");
      expect(lines.join("")).not.toContain("exec-read");
    } finally {
      log.mockRestore();
      if (previous === undefined) delete process.env.ORKESTRATOR_BRIDGE_DEBUG;
      else process.env.ORKESTRATOR_BRIDGE_DEBUG = previous;
    }
  });

  test("a reused controller attributes the second turn and restores its manager", async () => {
    const first = harness("first");
    const second = harness("second");
    const original = {
      handleControlMessage() {},
      async *handle(_ctx: unknown, request: unknown) {
        expect(request).toEqual(READ_REQUEST);
        yield 1;
      },
    };
    class Controller {
      controlledExecManager = original;
      async run() {
        for await (const response of this.controlledExecManager.handle({}, READ_REQUEST)) {
          expect(response).toBe(1);
        }
      }
    }
    const restore = instrumentSdk({
      stallDetectorPrototype: { startTimer() {}, trackActivity() {} },
      execControllerPrototype: Controller.prototype,
    });
    const controller = new Controller();
    try {
      await first.scope.follow(() => controller.run());
      expect(controller.controlledExecManager).toBe(original);
      first.scope.close();
      await second.scope.follow(() => controller.run());
      expect(controller.controlledExecManager).toBe(original);
      expect(second.snapshot()).toMatchObject({
        executionsCompleted: 1,
        recentExecutions: [{ kind: "readArgs", stage: "completed" }],
      });
      const closedCount = first.lines.length;
      first.scope.report("heartbeat");
      expect(first.lines.length).toBe(closedCount);
    } finally {
      restore();
      first.scope.close();
      second.scope.close();
    }
  });

  test("install reports coverage unavailable against a seam-less module", () => {
    resetSdkDiagnosticsForTests({});
    try {
      const h = harness("unavailable");
      expect(h.snapshot()).toMatchObject({
        coverage: "unavailable",
        transportCount: 0,
        executionsStarted: 0,
      });
      h.scope.close();
    } finally {
      resetSdkDiagnosticsForTests();
    }
  });

  test("install reports coverage unavailable when the hook or seam throws", () => {
    resetSdkDiagnosticsForTests({
      __orkestratorDiagnosticsV1: () => {
        throw new Error("hook failed");
      },
    });
    try {
      expect(harness("hook-throws").snapshot().coverage).toBe("unavailable");
    } finally {
      resetSdkDiagnosticsForTests();
    }
    resetSdkDiagnosticsForTests({
      __orkestratorDiagnosticsV1: (install: (seam: SdkDiagnosticSeam) => () => void) =>
        install({
          stallDetectorPrototype: {} as SdkDiagnosticSeam["stallDetectorPrototype"],
          execControllerPrototype: {} as SdkDiagnosticSeam["execControllerPrototype"],
        }),
    });
    try {
      expect(harness("bad-seam").snapshot().coverage).toBe("unavailable");
    } finally {
      resetSdkDiagnosticsForTests();
    }
  });

  test("instrumentSdk rejects a prototype that lacks the expected methods", () => {
    expect(() =>
      instrumentSdk({
        stallDetectorPrototype: {} as SdkDiagnosticSeam["stallDetectorPrototype"],
        execControllerPrototype: {} as SdkDiagnosticSeam["execControllerPrototype"],
      }),
    ).toThrow("Unsupported Cursor diagnostic seam");
  });
});

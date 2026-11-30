import { describe, expect, test } from "bun:test";
import type { TerminalInputRequest } from "./terminal-input-batcher";
import {
  parseTerminalLifecycleCommand,
  LOCAL_TERMINAL_INPUT_RESUME_COMMAND,
  TERMINAL_INPUT_CLOSED_MESSAGE,
  TERMINAL_INPUT_RESUME_COMMAND,
  TerminalInputSequencer,
  type TerminalInputSequencerOptions,
  type TerminalLifecycleOperation,
} from "./terminal-input-sequencer";

const tick = async () => {
  for (let index = 0; index < 25; index += 1) await Promise.resolve();
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

type Deferred = ReturnType<typeof deferred<void>>;

const outcome = (promise: Promise<unknown> | null) =>
  (promise ?? Promise.reject(new Error("not routed"))).then(
    () => "ok",
    (error: unknown) => `rejected: ${error instanceof Error ? error.message : String(error)}`,
  );

/** A sequencer whose HTTP and lifecycle sends are logged and answered at once. */
function harness(overrides: Partial<TerminalInputSequencerOptions> = {}) {
  const log: string[] = [];
  const sequencer = new TerminalInputSequencer({
    batchDelayMs: 0,
    sendInput: async (request: TerminalInputRequest) => {
      log.push(`http:${request.data}`);
      return { delivered: true };
    },
    runLifecycle: async (operation: TerminalLifecycleOperation) => {
      log.push(operation.command);
      return null;
    },
    ...overrides,
  });
  return { log, sequencer };
}

describe("parseTerminalLifecycleCommand", () => {
  test("maps each lifecycle command to the input it orders against", () => {
    expect(parseTerminalLifecycleCommand("detach_terminal", { sessionId: "s" })).toMatchObject({
      inputCommand: "terminal_write",
      kind: "close",
      sessionId: "s",
    });
    expect(
      parseTerminalLifecycleCommand("local_terminal_resize", { sessionId: "l", cols: 1 }),
    ).toMatchObject({ inputCommand: "local_terminal_write", kind: "resize" });
  });

  test("ignores other commands, missing session ids, and prototype keys", () => {
    expect(parseTerminalLifecycleCommand("get_projects", { sessionId: "s" })).toBeNull();
    expect(parseTerminalLifecycleCommand("terminal_resize", { sessionId: 1 })).toBeNull();
    expect(parseTerminalLifecycleCommand("toString", { sessionId: "s" })).toBeNull();
  });
});

describe("TerminalInputSequencer", () => {
  test("routes only terminal input and lifecycle commands", () => {
    const { sequencer } = harness();
    expect(sequencer.invoke("get_projects", {})).toBeNull();
    expect(sequencer.invoke("terminal_write", { sessionId: 1, data: "x" })).toBeNull();
    expect(sequencer.invoke("terminal_resize", { cols: 80 })).toBeNull();
  });

  test("answers resume commands itself, refusing a malformed one", async () => {
    const { log, sequencer } = harness();
    expect(await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual({
      resumed: false,
    });
    expect(await sequencer.invoke(LOCAL_TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual(
      { resumed: false },
    );
    expect(await outcome(sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, {}))).toContain(
      "requires a string sessionId",
    );
    expect(log).toEqual([]);
  });

  test("resume clears an overflow fence", async () => {
    const held = deferred<unknown>();
    const { log, sequencer } = harness({ maxPendingInputs: 1, sendInput: () => held.promise });
    const writes = ["a", "b"].map((data) =>
      outcome(sequencer.invoke("terminal_write", { sessionId: "s", data })),
    );
    expect((await Promise.all(writes)).every((value) => value.includes("queue limit"))).toBe(true);
    expect(await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual({
      resumed: true,
    });
    held.resolve({ delivered: true });
    sequencer.dispose();
    expect(log).toEqual([]);
  });

  test("a write issued after a resume waits for it", async () => {
    const held = deferred<unknown>();
    let failHttp = true;
    const { log, sequencer } = harness({
      sendInput: async (request) => {
        log.push(`http:${request.data}`);
        if (failHttp) throw new Error("http failed");
        return { delivered: true };
      },
      runLifecycle: () => held.promise,
    });
    expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }))).toBe(
      "rejected: http failed",
    );
    failHttp = false;
    const resize = outcome(sequencer.invoke("terminal_resize", { sessionId: "s" }));
    const resumed = sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" });
    const write = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "b" }));
    await tick();
    held.resolve(null);
    expect(await resize).toBe("ok");
    expect(await resumed).toEqual({ resumed: true });
    expect(await write).toBe("ok");
    expect(log).toEqual(["http:a", "http:b"]);
  });

  for (const pipelined of [false, true]) {
    test(`post-resume input waits behind lifecycle with an overflow fence (pipelined=${pipelined})`, async () => {
      const held = deferred<unknown>();
      const { log, sequencer } = harness({
        maxPendingInputs: 1,
        runLifecycle: () => held.promise,
        ...(pipelined ? { pipelined: { active: () => true, send: () => null } } : {}),
      });
      const resize = outcome(sequencer.invoke("terminal_resize", { sessionId: "s" }));
      await tick();
      const writes = ["a", "b"].map((data) =>
        outcome(sequencer.invoke("terminal_write", { sessionId: "s", data })),
      );
      expect((await Promise.all(writes)).every((value) => value.includes("queue limit"))).toBe(
        true,
      );
      const resumed = sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" });
      const next = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "new" }));
      await tick();
      expect(log).toEqual([]);
      held.resolve(null);
      expect(await resize).toBe("ok");
      expect(await resumed).toEqual({ resumed: true });
      expect(await next).toBe("ok");
      expect(log).toEqual(["http:new"]);
    });
  }

  test("resume rejects once disposed", async () => {
    const { sequencer } = harness();
    sequencer.dispose(new Error("replaced"));
    expect(await outcome(sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" }))).toBe(
      "rejected: replaced",
    );
  });

  test("bounds a lifecycle command by the send deadline and aborts it", async () => {
    let signal: AbortSignal | undefined;
    const { sequencer } = harness({
      sendTimeoutMs: 20,
      runLifecycle: (_operation, lifecycleSignal) => {
        signal = lifecycleSignal;
        return new Promise(() => undefined);
      },
    });
    expect(
      await outcome(sequencer.invoke("terminal_resize", { sessionId: "s", cols: 1, rows: 1 })),
    ).toContain("timed out");
    expect(signal?.aborted).toBe(true);
    // A timed-out resize fences later input rather than stranding it behind
    // the resize, and an explicit resume re-arms it.
    expect(
      await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "x" })),
    ).toContain("timed out");
    await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" });
    expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "x" }))).toBe(
      "ok",
    );
  });

  test("dispose rejects queued work and every later call", async () => {
    const held = deferred<unknown>();
    const { sequencer } = harness({ sendInput: () => held.promise });
    const write = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }));
    const close = outcome(sequencer.invoke("detach_terminal", { sessionId: "s" }));
    sequencer.dispose(new Error("replaced"));
    expect(await write).toBe("rejected: replaced");
    expect(await close).toBe("rejected: replaced");
    expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "t", data: "b" }))).toBe(
      "rejected: replaced",
    );
    expect(await outcome(sequencer.invoke("start_terminal_session", { sessionId: "t" }))).toBe(
      "rejected: replaced",
    );
  });

  test("forgets the oldest closed session beyond its memory", async () => {
    const { sequencer } = harness({ closedSessionMemory: 2 });
    for (const sessionId of ["a", "b", "c"]) {
      await sequencer.invoke("detach_terminal", { sessionId });
    }
    expect(sequencer.getStats().closedSessions).toBe(2);
    expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "a", data: "x" }))).toBe(
      "ok",
    );
    expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "c", data: "x" }))).toBe(
      `rejected: ${TERMINAL_INPUT_CLOSED_MESSAGE}`,
    );
  });

  test("forgets lifecycle bookkeeping once commands settle", async () => {
    const { sequencer } = harness();
    await Promise.all([
      sequencer.invoke("terminal_resize", { sessionId: "s", cols: 1, rows: 1 }),
      sequencer.invoke("terminal_resize", { sessionId: "s", cols: 2, rows: 2 }),
    ]);
    await tick();
    expect(sequencer.getStats()).toMatchObject({ pendingLifecycleOperations: 0, terminals: 0 });
  });

  for (const command of ["start_terminal_session", "terminal_resize"]) {
    for (const pipelined of [false, true]) {
      for (const limit of ["count", "bytes"] as const) {
        test(`${command}: bounds ${limit} before lifecycle completes (pipelined=${pipelined})`, async () => {
          const held = deferred<unknown>();
          const { log, sequencer } = harness({
            runLifecycle: () => held.promise,
            maxPendingInputs: limit === "count" ? 2 : 20,
            maxBatchBytes: 4,
            maxQueuedBytes: 4,
            ...(pipelined
              ? {
                  pipelined: {
                    active: () => true,
                    send: () => {
                      log.push("socket");
                      return Promise.resolve();
                    },
                  },
                }
              : {}),
          });
          const lifecycle = outcome(sequencer.invoke(command, { sessionId: "s" }));
          await tick();
          const writes = Array.from({ length: limit === "count" ? 3 : 6 }, () =>
            outcome(
              sequencer.invoke("terminal_write", {
                sessionId: "s",
                data: limit === "count" ? "x" : "😀",
              }),
            ),
          );
          // All rejected before releasing the lifecycle, including accepted predecessors.
          expect(
            (await Promise.all(writes)).every((value) => value.includes("queue limit exceeded")),
          ).toBe(true);
          expect(sequencer.getStats()).toMatchObject({
            pendingInputs: 0,
            reservedInputBytes: 0,
            failedTerminals: 1,
          });
          held.resolve(null);
          expect(await lifecycle).toBe("ok");
          expect(log).toEqual([]);
          expect(
            await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "z" })),
          ).toContain("queue limit exceeded");
          sequencer.dispose();
        });
      }
    }
  }

  test("overflow issued before start executes remains fenced", async () => {
    const { log, sequencer } = harness({ maxPendingInputs: 1 });
    const start = outcome(sequencer.invoke("start_terminal_session", { sessionId: "s" }));
    const first = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "x" }));
    const second = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "y" }));
    expect(
      (await Promise.all([first, second])).every((value) => value.includes("queue limit exceeded")),
    ).toBe(true);
    expect(await start).toBe("ok");
    expect(sequencer.getStats().failedTerminals).toBe(1);
    expect(log).toEqual(["start_terminal_session"]);
    await sequencer.invoke("start_terminal_session", { sessionId: "s" });
    expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "z" }))).toBe(
      "ok",
    );
  });

  test("disposal promptly releases writes waiting behind unresolved lifecycle work", async () => {
    const held = deferred<unknown>();
    const { log, sequencer } = harness({ runLifecycle: () => held.promise });
    const start = outcome(sequencer.invoke("start_terminal_session", { sessionId: "s" }));
    await tick();
    const write = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "held" }));
    expect(sequencer.getStats()).toMatchObject({ pendingInputs: 1, reservedInputBytes: 4 });
    sequencer.dispose(new Error("replaced"));
    expect(await write).toBe("rejected: replaced");
    expect(sequencer.getStats()).toMatchObject({ pendingInputs: 0, reservedInputBytes: 0 });
    expect(await start).toBe("rejected: replaced");
    await tick();
    expect(sequencer.getStats()).toMatchObject({ terminals: 0, pendingLifecycleOperations: 0 });
    held.resolve(null);
    expect(log).toEqual([]);
  });

  for (const command of ["start_terminal_session", "terminal_resize"]) {
    test(`${command}: reserves capacity before lifecycle execution and retains failure fences`, async () => {
      const held = deferred<unknown>();
      const calls: string[] = [];
      const { sequencer } = harness({
        maxTerminals: 2,
        runLifecycle: ({ sessionId }) => {
          calls.push(sessionId);
          return held.promise;
        },
      });
      const first = outcome(sequencer.invoke(command, { sessionId: "a" }));
      const second = outcome(sequencer.invoke(command, { sessionId: "b" }));
      expect(await outcome(sequencer.invoke(command, { sessionId: "c" }))).toContain(
        "capacity reached",
      );
      expect(sequencer.getStats().terminals).toBe(2);
      held.reject(new Error("lost response"));
      expect(await Promise.all([first, second])).toEqual([
        "rejected: lost response",
        "rejected: lost response",
      ]);
      expect(await outcome(sequencer.invoke(command, { sessionId: "c" }))).toContain(
        "capacity reached",
      );
      expect(sequencer.getStats()).toMatchObject({ terminals: 2, failedTerminals: 2 });
      expect(calls).toEqual(["a", "b"]);
      sequencer.dispose();
    });
  }

  test("writes waiting behind a resize preserve issue order", async () => {
    const held = deferred<unknown>();
    const { log, sequencer } = harness({ runLifecycle: () => held.promise });
    const resize = sequencer.invoke("terminal_resize", { sessionId: "s" });
    const writes = ["a", "b", "c"].map((data) =>
      sequencer.invoke("terminal_write", { sessionId: "s", data }),
    );
    await tick();
    expect(log).toEqual([]);
    held.resolve(null);
    await Promise.all([resize, ...writes]);
    expect(log.join("").replaceAll("http:", "")).toBe("abc");
    expect(sequencer.getStats()).toMatchObject({
      terminals: 0,
      pendingInputs: 0,
      reservedInputBytes: 0,
    });
  });

  describe("pipelined input", () => {
    function pipelinedHarness() {
      const acks: Deferred[] = [];
      let usable = true;
      const { log, sequencer } = harness({
        pipelined: {
          active: () => true,
          send: (request) => {
            if (!usable) return null;
            log.push(`socket:${request.data}`);
            const ack = deferred();
            acks.push(ack);
            return ack.promise;
          },
        },
      });
      return {
        log,
        sequencer,
        acks,
        setUsable: (value: boolean) => {
          usable = value;
        },
      };
    }

    test("sends consecutive writes without waiting for acknowledgements", async () => {
      const { log, sequencer, acks } = pipelinedHarness();
      const writes = ["a", "b", "c"].map((data) =>
        outcome(sequencer.invoke("terminal_write", { sessionId: "s", data })),
      );
      await tick();
      expect(log).toEqual(["socket:a", "socket:b", "socket:c"]);
      for (const ack of acks) ack.resolve();
      expect(await Promise.all(writes)).toEqual(["ok", "ok", "ok"]);
    });

    for (const failure of ["send", "acknowledgement"] as const) {
      test(`${failure} failure fences queued input, HTTP fallback and recovered sockets until resume`, async () => {
        const ack = deferred();
        let usable = true;
        let enabled = true;
        let failSend = failure === "send";
        const { log, sequencer } = harness({
          pipelined: {
            active: () => enabled,
            send: (request) => {
              if (!usable) return null;
              log.push(`socket:${request.data}`);
              if (failSend) throw new Error("socket lost");
              return request.data === "old" ? ack.promise : Promise.resolve();
            },
          },
        });
        const first = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "old" }));
        await tick();
        if (failure === "acknowledgement") ack.reject(new Error("socket lost"));
        const queued = outcome(
          sequencer.invoke("terminal_write", { sessionId: "s", data: "queued" }),
        );
        expect(await first).toBe("rejected: socket lost");
        expect(await queued).toBe("rejected: socket lost");
        usable = false;
        expect(
          await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "http" })),
        ).toBe("rejected: socket lost");
        enabled = false;
        expect(
          await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "direct" })),
        ).toBe("rejected: socket lost");
        enabled = true;
        usable = true;
        failSend = false;
        expect(
          await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "socket" })),
        ).toBe("rejected: socket lost");
        expect(log).toEqual(["socket:old"]);
        expect(await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual({
          resumed: true,
        });
        expect(
          await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "new" })),
        ).toBe("ok");
        usable = false;
        expect(
          await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "fresh" })),
        ).toBe("ok");
        expect(log).toEqual(["socket:old", "socket:new", "http:fresh"]);
      });
    }

    test("resume waits for cancelled callers' dispatched writes", async () => {
      const { log, sequencer, acks } = pipelinedHarness();
      const old = ["a", "b"].map((data) =>
        outcome(sequencer.invoke("terminal_write", { sessionId: "s", data })),
      );
      await tick();
      expect(log).toEqual(["socket:a", "socket:b"]);
      acks[0]!.reject(new Error("socket lost"));
      expect(await Promise.all(old)).toEqual(["rejected: socket lost", "rejected: socket lost"]);
      const resume = sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" });
      const fresh = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "new" }));
      await tick();
      expect(log).toEqual(["socket:a", "socket:b"]);
      acks[1]!.reject(new Error("late socket loss"));
      expect(await resume).toEqual({ resumed: true });
      await tick();
      acks[2]!.resolve();
      expect(await fresh).toBe("ok");
      expect(log).toEqual(["socket:a", "socket:b", "socket:new"]);
      expect(await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual({
        resumed: false,
      });
    });

    test("a late acknowledgement failure cannot fence a restarted session", async () => {
      const { log, sequencer, acks } = pipelinedHarness();
      const old = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "old" }));
      await tick();
      await sequencer.invoke("start_terminal_session", { sessionId: "s" });
      acks[0]!.reject(new Error("late socket loss"));
      expect(await old).toBe("rejected: late socket loss");
      await tick();
      const fresh = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "new" }));
      await tick();
      expect(log).toEqual(["socket:old", "start_terminal_session", "socket:new"]);
      acks[1]!.resolve();
      expect(await fresh).toBe("ok");
      expect(await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual({
        resumed: false,
      });
    });

    test("a lifecycle command waits for every outstanding acknowledgement", async () => {
      const { log, sequencer, acks } = pipelinedHarness();
      const write = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }));
      await tick();
      const close = outcome(sequencer.invoke("detach_terminal", { sessionId: "s" }));
      await tick();
      expect(log).toEqual(["socket:a"]);
      acks[0]!.resolve();
      expect(await Promise.all([write, close])).toEqual(["ok", "ok"]);
      expect(log).toEqual(["socket:a", "detach_terminal"]);
    });

    test("resize drains only earlier acknowledgements and never waits on its own later writes", async () => {
      const { log, sequencer, acks } = pipelinedHarness();
      const first = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }));
      const resize = outcome(sequencer.invoke("terminal_resize", { sessionId: "s" }));
      const second = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "b" }));
      await tick();
      expect(log).toEqual(["socket:a"]);
      acks[0]!.resolve();
      await tick();
      expect(log).toEqual(["socket:a", "terminal_resize", "socket:b"]);
      acks[1]!.resolve();
      expect(await Promise.all([first, resize, second])).toEqual(["ok", "ok", "ok"]);
    });

    test("falls back to HTTP when the channel cannot carry a write", async () => {
      const { log, sequencer, setUsable } = pipelinedHarness();
      setUsable(false);
      expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }))).toBe(
        "ok",
      );
      expect(log).toEqual(["http:a"]);
    });

    test("an HTTP fallback waits for every earlier socket acknowledgement", async () => {
      const { log, sequencer, acks, setUsable } = pipelinedHarness();
      const viaSocket = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }));
      await tick();
      setUsable(false);
      const viaHttp = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "b" }));
      await tick();
      // HTTP is not ordered with the socket at the gateway: "b" must wait.
      expect(log).toEqual(["socket:a"]);
      acks[0]!.resolve();
      expect(await Promise.all([viaSocket, viaHttp])).toEqual(["ok", "ok"]);
      expect(log).toEqual(["socket:a", "http:b"]);
    });

    test("an HTTP fallback behind a lost socket write is fenced, not sent", async () => {
      const { log, sequencer, acks, setUsable } = pipelinedHarness();
      const viaSocket = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }));
      await tick();
      setUsable(false);
      const viaHttp = outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "b" }));
      await tick();
      acks[0]!.reject(new Error("socket lost"));
      expect(await Promise.all([viaSocket, viaHttp])).toEqual([
        "rejected: socket lost",
        "rejected: socket lost",
      ]);
      expect(log).toEqual(["socket:a"]);
    });

    test("an accepted channel write does not re-arm a failed HTTP queue; resume does", async () => {
      let failHttp = true;
      let usable = false;
      const log: string[] = [];
      const sequencer = new TerminalInputSequencer({
        batchDelayMs: 0,
        sendInput: async (request) => {
          log.push(`http:${request.data}`);
          if (failHttp) throw new Error("http failed");
          return { delivered: true };
        },
        runLifecycle: async () => null,
        pipelined: {
          active: () => true,
          send: (request) => {
            if (!usable) return null;
            log.push(`socket:${request.data}`);
            return Promise.resolve();
          },
        },
      });
      expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "a" }))).toBe(
        "rejected: http failed",
      );
      usable = true;
      failHttp = false;
      const viaSocket = await outcome(
        sequencer.invoke("terminal_write", { sessionId: "s", data: "b" }),
      );
      usable = false;
      const viaHttp = await outcome(
        sequencer.invoke("terminal_write", { sessionId: "s", data: "c" }),
      );
      expect([viaSocket, viaHttp]).toEqual(["rejected: http failed", "rejected: http failed"]);
      expect(log).toEqual(["http:a"]);

      expect(await sequencer.invoke(TERMINAL_INPUT_RESUME_COMMAND, { sessionId: "s" })).toEqual({
        resumed: true,
      });
      usable = true;
      expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "d" }))).toBe(
        "ok",
      );
      usable = false;
      expect(await outcome(sequencer.invoke("terminal_write", { sessionId: "s", data: "e" }))).toBe(
        "ok",
      );
      expect(log).toEqual(["http:a", "socket:d", "http:e"]);
    });
  });
});

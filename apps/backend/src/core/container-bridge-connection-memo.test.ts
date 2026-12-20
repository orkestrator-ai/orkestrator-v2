import { describe, expect, test } from "bun:test";
import {
  CONTAINER_BRIDGE_CONNECTION_REUSE_MS,
  ContainerBridgeConnectionMemo,
} from "./container-bridge-connection-memo.js";
import { LOCAL_SERVER_HEALTHY_REUSE_MS, LocalServerRuntime } from "./local-server-runtime.js";

const CONTAINER = "0123456789abcdef0123456789abcdef";

describe("container bridge connection memo", () => {
  test("uses the same reuse window as local bridges", () => {
    expect(CONTAINER_BRIDGE_CONNECTION_REUSE_MS).toBe(LOCAL_SERVER_HEALTHY_REUSE_MS);
  });

  test("answers a checked connection inside the window and nothing after it", () => {
    let now = 1_000;
    const memo = new ContainerBridgeConnectionMemo(() => now);
    memo.rememberStart("claude", CONTAINER, { hostPort: 5123, authToken: "tok", wasRunning: true });
    expect(memo.checked("claude", CONTAINER)).toEqual({ hostPort: 5123, authToken: "tok" });
    // Docker accepts a unique prefix; so does the memo, either way round.
    expect(memo.checked("claude", CONTAINER.slice(0, 12))).toEqual({
      hostPort: 5123,
      authToken: "tok",
    });
    expect(memo.checked("codex", CONTAINER)).toBeUndefined();
    now += CONTAINER_BRIDGE_CONNECTION_REUSE_MS - 1;
    expect(memo.checked("claude", CONTAINER)).toBeDefined();
    now += 1;
    expect(memo.checked("claude", CONTAINER)).toBeUndefined();
    // An expired entry is dropped, not kept.
    expect(memo.size).toBe(0);
  });

  test("remembers every started bridge kind past the reuse window and its invalidations", () => {
    let now = 1_000;
    const memo = new ContainerBridgeConnectionMemo(() => now, 2_000, 2);
    memo.rememberStart("codex", CONTAINER, { hostPort: 5123, authToken: "tok" });
    memo.rememberStart("claude", CONTAINER.slice(0, 12), { hostPort: 5124, authToken: "tok" });
    memo.rememberStart("pi", CONTAINER, { error: "no connection" });
    now += CONTAINER_BRIDGE_CONNECTION_REUSE_MS * 10;
    memo.forget(undefined, CONTAINER);
    expect(memo.checked("codex", CONTAINER)).toBeUndefined();
    expect(memo.startedAgents(CONTAINER).sort()).toEqual(["claude", "codex"]);
    expect(memo.startedAgents("ffffffffffff")).toEqual([]);
    // Bounded by container count.
    memo.rememberStart("codex", "aaaaaaaaaaaa", { hostPort: 1, authToken: "a" });
    memo.rememberStart("codex", "bbbbbbbbbbbb", { hostPort: 2, authToken: "b" });
    expect(memo.startedAgents(CONTAINER)).toEqual([]);
    memo.forgetStarted("bbbbbbbbbbbb");
    expect(memo.startedAgents("bbbbbbbbbbbb")).toEqual([]);
    expect(memo.startedAgents("aaaaaaaaaaaa")).toEqual(["codex"]);
  });

  test("a clock that went backwards is not trusted", () => {
    let now = 10_000;
    const memo = new ContainerBridgeConnectionMemo(() => now);
    memo.rememberStart("claude", CONTAINER, { hostPort: 5123, authToken: "tok" });
    now -= 1;
    expect(memo.checked("claude", CONTAINER)).toBeUndefined();
  });

  test("records only answers that name a connection", () => {
    const memo = new ContainerBridgeConnectionMemo(() => 0);
    for (const answer of [
      undefined,
      null,
      "applied",
      true,
      { hostPort: 0, authToken: "tok" },
      { hostPort: 5123 },
      { hostPort: 5123, authToken: "" },
      { hostPort: "5123", authToken: "tok" },
    ]) {
      memo.rememberStart("claude", CONTAINER, answer);
    }
    memo.rememberStart("claude", "  ", { hostPort: 5123, authToken: "tok" });
    expect(memo.size).toBe(0);
  });

  test("forgets one agent, every agent of a container, or one agent everywhere", () => {
    const memo = new ContainerBridgeConnectionMemo(() => 0);
    const remember = (agent: string, id: string) =>
      memo.rememberStart(agent, id, { hostPort: 5123, authToken: "tok" });
    remember("claude", CONTAINER);
    remember("codex", CONTAINER);
    remember("claude", "other-container");
    memo.forget("codex", CONTAINER.slice(0, 12));
    expect(memo.checked("codex", CONTAINER)).toBeUndefined();
    expect(memo.checked("claude", CONTAINER)).toBeDefined();
    remember("codex", CONTAINER);
    memo.forget(undefined, CONTAINER);
    expect(memo.checked("claude", CONTAINER)).toBeUndefined();
    expect(memo.checked("codex", CONTAINER)).toBeUndefined();
    expect(memo.checked("claude", "other-container")).toBeDefined();
    memo.forgetAgent("claude");
    expect(memo.size).toBe(0);
  });

  test("keeps at most its bound, dropping the oldest entry", () => {
    const memo = new ContainerBridgeConnectionMemo(() => 0, 2_000, 2);
    for (const id of ["container-a", "container-b", "container-c"]) {
      memo.rememberStart("claude", id, { hostPort: 5123, authToken: "tok" });
    }
    expect(memo.size).toBe(2);
    expect(memo.checked("claude", "container-a")).toBeUndefined();
    expect(memo.checked("claude", "container-c")).toBeDefined();
  });

  test("the bridge queue clears the entry as any operation begins and records a finished start", async () => {
    const runtime = new LocalServerRuntime();
    const memo = runtime.containerConnections;
    try {
      const started = await runtime.enqueueContainerBridgeOperation(
        "claude",
        CONTAINER,
        async () => ({
          hostPort: 5123,
          authToken: "first",
          wasRunning: false,
        }),
      );
      expect(started.authToken).toBe("first");
      expect(memo.checked("claude", CONTAINER)).toEqual({ hostPort: 5123, authToken: "first" });

      // A stop (or a login sync, or an account reconcile) clears it while it
      // runs, and leaves nothing behind.
      let seenDuringStop: unknown = "unset";
      await runtime.enqueueContainerBridgeOperation("claude", CONTAINER, async () => {
        seenDuringStop = memo.checked("claude", CONTAINER);
      });
      expect(seenDuringStop).toBeUndefined();
      expect(memo.checked("claude", CONTAINER)).toBeUndefined();

      // A failed start records nothing.
      await runtime.enqueueContainerBridgeOperation("claude", CONTAINER, async () => ({
        hostPort: 5123,
        authToken: "second",
      }));
      await expect(
        runtime.enqueueContainerBridgeOperation("claude", CONTAINER, async () => {
          throw new Error("bridge did not start");
        }),
      ).rejects.toThrow("bridge did not start");
      expect(memo.checked("claude", CONTAINER)).toBeUndefined();

      // A login renewal clears the platform.
      await runtime.enqueueContainerBridgeOperation("claude", CONTAINER, async () => ({
        hostPort: 5123,
        authToken: "third",
      }));
      runtime.markLoginStale("claude");
      expect(memo.checked("claude", CONTAINER)).toBeUndefined();
    } finally {
      await runtime.shutdown();
    }
  });
});

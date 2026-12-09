/**
 * Reads of a container session reuse the bridge connection a start just
 * checked instead of running the start command again (efficiency report T-1,
 * `git show 57152c1e1:plans/efficiency/2002-container-read-and-start-path.md`).
 * A start command costs ten Docker processes and two HTTP probes in the Claude
 * fixture (`tests/commands-process-coverage.test.ts`, "efficiency 2002"), so
 * the count of start invocations here is the count of that work.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { LocalServerRuntime } from "../local-server-runtime.js";
import { CONTAINER_BRIDGE_CONNECTION_REUSE_MS } from "../container-bridge-connection-memo.js";
import { ContainerBridgeConnectionMemo } from "../container-bridge-connection-memo.js";
import {
  beginContainerOperation,
  completeContainerOperation,
} from "../containers/lifecycle-service.js";
import type { CommandContext } from "../commands/context.js";
import { NativeAgentService, type EnsureNativeAgentSessionInput } from "./service.js";
import type { NativeAgentRuntimeProvider } from "./service-shared.js";
import type { StorageService } from "../storage/service.js";
import { addEnvironment, createStorage } from "./service-projection-test-support.js";
import type { ProviderResolution } from "./provider-registry.js";

const CONTAINER = "0123456789abcdef0123456789abcdef";
const INPUT: EnsureNativeAgentSessionInput = {
  environmentId: "env-1",
  agent: "claude",
  logicalSessionKey: "tab-1",
} as EnsureNativeAgentSessionInput;

type Internals = {
  observeProvider(
    input: EnsureNativeAgentSessionInput,
  ): Promise<NativeAgentRuntimeProvider | undefined>;
  provider(
    input: EnsureNativeAgentSessionInput,
    purpose?: ProviderResolution,
  ): Promise<NativeAgentRuntimeProvider>;
};

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A bridge stand-in answering every request with `status`. */
async function fakeBridge(
  status: () => number | Promise<number>,
): Promise<{ port: number; requests: () => number }> {
  let requests = 0;
  const server = http.createServer(async (_request, response) => {
    requests += 1;
    response.writeHead(await status(), { "content-type": "application/json" });
    response.end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { port: (server.address() as AddressInfo).port, requests: () => requests };
}

/**
 * A service over one container environment whose `start_<agent>_server`
 * runs through a real bridge-operation queue, as the command registry's
 * does, answering with whatever `bridge` currently holds.
 */
async function containerService(bridge: { hostPort: number; authToken: string }) {
  let now = 1_000_000;
  const runtime = new LocalServerRuntime();
  // The runtime's own memo reads the wall clock; this one reads the test's.
  const memo = new ContainerBridgeConnectionMemo(() => now);
  Object.defineProperty(runtime, "containerConnections", { value: memo });
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-container-reads-"));
  const storage = await createStorage(dataDir);
  await addEnvironment(storage, {
    environmentType: "containerized",
    containerId: CONTAINER,
    worktreePath: undefined,
  });
  let starts = 0;
  let beforeStartReturns: (() => Promise<void>) | undefined;
  const invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    if (command === "peek_container_agent_bridge") return { ...bridge } as T;
    if (command !== "start_claude_server") throw new Error(`Unexpected command: ${command}`);
    starts += 1;
    return runtime.enqueueContainerBridgeOperation(
      "claude",
      String(args?.containerId),
      async () => {
        const answer = { ...bridge, wasRunning: true };
        await beforeStartReturns?.();
        return answer;
      },
    ) as Promise<T>;
  };
  const service = new NativeAgentService(storage, invoke, {
    now: () => now,
    checkedContainerBridgeConnection: (agent, containerId) => memo.checked(agent, containerId),
    forgetContainerBridgeConnection: (agent, containerId, connection) =>
      memo.forgetFailedConnection(agent, containerId, connection),
  });
  cleanups.push(async () => {
    await service.shutdown();
    await runtime.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  return {
    storage: storage as StorageService,
    runtime,
    memo,
    internals: service as unknown as Internals,
    starts: () => starts,
    pauseNextStart: () => {
      const started = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      beforeStartReturns = async () => {
        beforeStartReturns = undefined;
        started.resolve();
        await resume.promise;
      };
      return { started: started.promise, resume: resume.resolve };
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe("container session reads", () => {
  test("consecutive reads inside the window run no start; the first after it runs one", async () => {
    const bridge = await fakeBridge(() => 200);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    const first = await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(1);
    for (let read = 0; read < 10; read += 1) {
      fixture.advance(100);
      expect(await fixture.internals.provider(INPUT, "read")).toBe(first);
    }
    expect(fixture.starts()).toBe(1);
    fixture.advance(CONTAINER_BRIDGE_CONNECTION_REUSE_MS);
    expect(await fixture.internals.provider(INPUT, "read")).toBe(first);
    expect(fixture.starts()).toBe(2);
  });

  test("dispatch and other mutations always run the full start", async () => {
    const bridge = await fakeBridge(() => 200);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    await fixture.internals.provider(INPUT, "read");
    await fixture.internals.provider(INPUT);
    await fixture.internals.provider(INPUT, "full");
    expect(fixture.starts()).toBe(3);
  });

  test("a container lifecycle operation clears the checked connection", async () => {
    const bridge = await fakeBridge(() => 200);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    await fixture.internals.provider(INPUT, "read");
    const context = {
      storage: fixture.storage,
      emit: () => undefined,
      runtime: { localServers: fixture.runtime },
    } as unknown as Pick<CommandContext, "storage" | "emit" | "runtime">;
    const admission = await beginContainerOperation(context, "env-1", "start");
    if (admission.kind !== "begun") throw new Error("Expected a new operation");
    expect(fixture.memo.checked("claude", CONTAINER)).toBeUndefined();

    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(2);
    expect(fixture.memo.checked("claude", CONTAINER)).toBeDefined();
    await completeContainerOperation(
      context,
      "env-1",
      admission.operation.operationId,
      "succeeded",
    );
    expect(fixture.memo.checked("claude", CONTAINER)).toBeUndefined();
    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(3);
  });

  test("an account or login change clears the checked connection", async () => {
    const bridge = await fakeBridge(() => 200);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    await fixture.internals.provider(INPUT, "read");
    // `switchActiveAccount` and a login renewal both clear the platform.
    fixture.runtime.markLoginStale("claude");
    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(2);
    fixture.memo.forgetAgent("claude");
    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(3);
  });

  test("an account switch fences the result of an in-flight start", async () => {
    const bridge = await fakeBridge(() => 200);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    const pause = fixture.pauseNextStart();
    const pending = fixture.internals.provider(INPUT, "read");
    await pause.started;
    fixture.memo.forgetAgent("claude");
    pause.resume();
    await pending;
    expect(fixture.memo.checked("claude", CONTAINER)).toBeUndefined();
    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(2);
  });

  test("a provider cached by observation invalidates a checked connection on 401", async () => {
    let status = 200;
    const bridge = await fakeBridge(() => status);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    const observed = await fixture.internals.observeProvider(INPUT);
    if (!observed) throw new Error("Expected observation to cache a provider");
    expect(fixture.starts()).toBe(0);

    const provider = await fixture.internals.provider(INPUT, "read");
    expect(provider).toBe(observed);
    expect(await fixture.internals.provider(INPUT, "read")).toBe(observed);
    expect(fixture.starts()).toBe(1);
    status = 401;
    await provider.messages("session-1").catch(() => undefined);
    expect(bridge.requests()).toBeGreaterThan(0);
    expect(fixture.memo.checked("claude", CONTAINER)).toBeUndefined();
    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(2);
  });

  test("a 401 clears the connection and the next read finds the replaced bridge", async () => {
    let status = 200;
    const old = await fakeBridge(() => status);
    const replacement = await fakeBridge(() => 200);
    const current = { hostPort: old.port, authToken: "okb_old" };
    const fixture = await containerService(current);
    const before = await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(1);

    // The bridge was replaced behind the backend's back (a renderer
    // readiness request): the old token is refused.
    status = 401;
    Object.assign(current, { hostPort: replacement.port, authToken: "okb_new" });
    await before.messages("session-1").catch(() => undefined);
    expect(old.requests()).toBeGreaterThan(0);
    expect(fixture.memo.checked("claude", CONTAINER)).toBeUndefined();

    // Still inside the window, the next read runs the full start and gets a
    // provider for the new generation.
    const after = await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(2);
    expect(after).not.toBe(before);
    expect(fixture.memo.checked("claude", CONTAINER)).toEqual({
      hostPort: replacement.port,
      authToken: "okb_new",
    });
  });

  test("a retired provider's late 401 leaves the checked replacement reusable", async () => {
    const requested = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<number>();
    const bridge = await fakeBridge(() => {
      requested.resolve();
      return reply.promise;
    });
    const current = { hostPort: bridge.port, authToken: "okb_old" };
    const fixture = await containerService(current);
    const retired = await fixture.internals.provider(INPUT, "read");
    const pending = retired.messages("session-1").catch(() => undefined);
    try {
      await requested.promise;
      current.authToken = "okb_new";
      const replacement = await fixture.internals.provider(INPUT, "full");
      expect(replacement).not.toBe(retired);
      reply.resolve(401);
      await pending;
      expect(await fixture.internals.provider(INPUT, "read")).toBe(replacement);
      expect(fixture.starts()).toBe(2);
    } finally {
      reply.resolve(401);
      await pending;
    }
  });

  test.each([
    [404, 1],
    [503, 2],
  ])("a bridge HTTP %i leaves the next read at %i start checks", async (status, starts) => {
    const bridge = await fakeBridge(() => status);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    const provider = await fixture.internals.provider(INPUT, "read");
    await provider.messages("session-1").catch(() => undefined);
    expect(bridge.requests()).toBeGreaterThan(0);
    await fixture.internals.provider(INPUT, "read");
    expect(fixture.starts()).toBe(starts);
  });

  test("a request that fails to connect clears the connection too", async () => {
    const bridge = await fakeBridge(() => 200);
    const current = { hostPort: bridge.port, authToken: "okb_old" };
    const fixture = await containerService(current);
    const before = await fixture.internals.provider(INPUT, "read");
    // Close the stand-in: the next request is refused at connect.
    await cleanups.shift()?.();
    await before.messages("session-1").catch(() => undefined);
    expect(fixture.memo.checked("claude", CONTAINER)).toBeUndefined();
  });

  test("a request its caller aborted does not clear the connection", async () => {
    const bridge = await fakeBridge(() => 200);
    const fixture = await containerService({ hostPort: bridge.port, authToken: "okb_first" });
    await fixture.internals.provider(INPUT, "read");
    const { fetchReportingBridgeFailures } = await import("./container-bridge-reads.js");
    let reported = 0;
    const reporting = fetchReportingBridgeFailures(() => {
      reported += 1;
    });
    const controller = new AbortController();
    controller.abort();
    await expect(
      reporting(`http://127.0.0.1:${bridge.port}/`, { signal: controller.signal }),
    ).rejects.toThrow();
    expect(reported).toBe(0);
    expect(fixture.memo.checked("claude", CONTAINER)).toBeDefined();
  });
});

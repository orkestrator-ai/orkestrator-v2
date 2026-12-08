import { afterEach, expect, jest, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { flushMicrotasks, installFakeReadCoordinator } from "@/lib/testing/read-coordinator";
import {
  IN_TREE_DOCKER_POLL_INTERVAL_MS,
  useNodeDockerAvailability,
  useNodeDockerStatus,
} from "./useNodeDockerAvailability";

const windows: WindowScope[] = [];
afterEach(() => {
  cleanup();
  for (const windowScope of windows.splice(0)) windowScope.dispose();
});

test("one node's answer is never shown for another", async () => {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  const pending = Promise.withResolvers<{ available: boolean; reason: null }>();
  const leaf = (id: string, answer: unknown): NodeScope =>
    windowScope.open({
      role: "leaf",
      client: new FakeNodeClient({
        nodeId: id as BackendId,
        invoke: { check_docker: () => answer },
      }),
    });
  const first = leaf("bk_first", { available: true, reason: null });
  const second = leaf("bk_second", pending.promise);
  const view = renderHook(({ scope }) => useNodeDockerAvailability(scope), {
    initialProps: { scope: first },
  });
  await waitFor(() => expect(view.result.current).toBe(true));
  view.rerender({ scope: second });
  expect(view.result.current).toBeNull();
  pending.resolve({ available: false, reason: null });
  await waitFor(() => expect(view.result.current).toBe(false));
});

test("a rejected first Docker read settles as failed on that node", async () => {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  const check = Promise.withResolvers<never>();
  const scope = windowScope.open({
    role: "leaf",
    client: new FakeNodeClient({
      nodeId: "bk_failed" as BackendId,
      invoke: { check_docker: () => check.promise },
    }),
  });
  const view = renderHook(() => useNodeDockerStatus(scope));
  expect(view.result.current).toMatchObject({ available: null, checkFailed: false });
  await act(async () => check.reject(new Error("Docker check failed")));
  expect(view.result.current).toMatchObject({ available: null, checkFailed: true });
});

test("the probe reads nothing while the window is hidden, and once on its return", async () => {
  const reads = installFakeReadCoordinator();
  jest.useFakeTimers();
  try {
    const windowScope = new WindowScope();
    windows.push(windowScope);
    let probes = 0;
    const scope = windowScope.open({
      role: "leaf",
      client: new FakeNodeClient({
        nodeId: "bk_poll" as BackendId,
        invoke: {
          check_docker: () => {
            probes += 1;
            return { available: true, reason: null };
          },
        },
      }),
    });
    const view = renderHook(() => useNodeDockerAvailability(scope));
    await act(async () => flushMicrotasks());
    expect(view.result.current).toBe(true);
    expect(probes).toBe(1);

    reads.document.setVisibility("hidden");
    await act(async () => {
      jest.advanceTimersByTime(IN_TREE_DOCKER_POLL_INTERVAL_MS * 3);
      await flushMicrotasks();
    });
    expect(probes).toBe(1);

    reads.document.setVisibility("visible");
    await act(async () => {
      jest.advanceTimersByTime(2_000);
      await flushMicrotasks();
    });
    expect(probes).toBe(2);
  } finally {
    jest.useRealTimers();
    resetReadCoordinatorForTests();
  }
});

test("an unchanged answer keeps the state and does not re-render", async () => {
  installFakeReadCoordinator();
  jest.useFakeTimers();
  try {
    const windowScope = new WindowScope();
    windows.push(windowScope);
    let probes = 0;
    const scope = windowScope.open({
      role: "leaf",
      client: new FakeNodeClient({
        nodeId: "bk_same" as BackendId,
        invoke: {
          check_docker: () => {
            probes += 1;
            return { available: false, reason: null };
          },
        },
      }),
    });
    let renders = 0;
    const view = renderHook(() => {
      renders += 1;
      return useNodeDockerAvailability(scope);
    });
    await act(async () => flushMicrotasks());
    expect(view.result.current).toBe(false);
    const settledRenders = renders;

    await act(async () => {
      jest.advanceTimersByTime(IN_TREE_DOCKER_POLL_INTERVAL_MS + 1_000);
      await flushMicrotasks();
    });
    expect(probes).toBe(2);
    expect(view.result.current).toBe(false);
    expect(renders).toBe(settledRenders);
  } finally {
    jest.useRealTimers();
    resetReadCoordinatorForTests();
  }
});

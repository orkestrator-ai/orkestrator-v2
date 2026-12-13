import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { MoveIntent, MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import { useLinearMoveObserver } from "./useLinearMoveObserver";

/** The board's observation of backend-owned Linear moves (`start_linear_move`). */

function snapshot(fields: Partial<MoveSnapshot> = {}): MoveSnapshot {
  return {
    operationId: "op",
    installationId: "node",
    requestId: "request",
    revision: 3,
    state: "succeeded",
    stage: "succeeded",
    actions: [],
    issues: [{ issueId: "a", outcome: "moved" }],
    ...fields,
  };
}
const running = (fields: Partial<MoveSnapshot> = {}) =>
  snapshot({ state: "running", stage: "moving", actions: ["refresh"], ...fields });

function api() {
  return {
    getLinearMove: mock(
      async (_project: string, _request?: string): Promise<MoveSnapshot | null> => null,
    ),
    startLinearMove: mock(async (intent: MoveIntent) => snapshot({ requestId: intent.requestId })),
    retryLinearMove: mock(
      async (_project: string, _operation: string, _revision: number): Promise<MoveSnapshot> =>
        snapshot(),
    ),
  };
}
const intent = (issueIds: string[], anchor?: MoveIntent["anchor"]): MoveIntent => ({
  projectId: "project",
  requestId: "request",
  stateId: "review",
  issueIds,
  ...(anchor !== undefined ? { anchor } : {}),
});

beforeEach(() => mockToastError.mockClear());
afterEach(cleanup);

test("a batch that settles between two reads still refreshes the board once", async () => {
  const backend = api();
  backend.getLinearMove.mockImplementation(async () => snapshot({ operationId: "old" }));
  const refresh = mock(() => undefined);
  renderHook(() => useLinearMoveObserver(backend, "project", true, refresh));
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalledTimes(1));
  // The board loaded after the old batch settled: nothing to refresh.
  expect(refresh).not.toHaveBeenCalled();
  // Another client's batch runs and settles before this board looks again.
  backend.getLinearMove.mockImplementation(async () => snapshot({ operationId: "new" }));
  act(() => void window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  // Reading the same settled batch again changes nothing.
  act(() => void window.dispatchEvent(new Event("focus")));
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalledTimes(3));
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("a relinked board drops the previous board's progress", async () => {
  const backend = api();
  const failed = snapshot({ state: "failed", actions: ["retry", "review"] });
  backend.getLinearMove.mockImplementation(async () => failed);
  const { result, rerender } = renderHook(
    ({ linked }) => useLinearMoveObserver(backend, "project", linked, () => undefined),
    { initialProps: { linked: true } },
  );
  await waitFor(() => expect(result.current.progress).toEqual(failed));
  rerender({ linked: false });
  expect(result.current.progress).toBeNull();
  // The new board has no moves of its own.
  backend.getLinearMove.mockImplementation(async () => null);
  rerender({ linked: true });
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(result.current.progress).toBeNull());
});

test("a lost start answer is recovered by request id without a second start", async () => {
  const backend = api();
  backend.startLinearMove.mockImplementation(async () => {
    throw new Error("connection reset");
  });
  const { result } = renderHook(() =>
    useLinearMoveObserver(backend, "project", true, () => undefined),
  );
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalled());
  backend.getLinearMove.mockImplementation(async (_project, request) =>
    request === "request" ? snapshot() : null,
  );
  let moved: MoveSnapshot | undefined;
  await act(async () => {
    moved = await result.current.observeMove(intent(["a"]));
  });
  expect(moved).toMatchObject({ state: "succeeded" });
  expect(backend.startLinearMove).toHaveBeenCalledTimes(1);
  expect(backend.getLinearMove).toHaveBeenLastCalledWith("project", "request");
});

test("unlinking mid-move returns the running batch instead of waiting for it", async () => {
  const backend = api();
  backend.startLinearMove.mockImplementation(async () => running());
  backend.getLinearMove.mockImplementation(async (_project, request) =>
    request ? running() : null,
  );
  const { result, rerender } = renderHook(
    ({ linked }) => useLinearMoveObserver(backend, "project", linked, () => undefined),
    { initialProps: { linked: true } },
  );
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalled());
  let pending!: Promise<MoveSnapshot>;
  act(() => {
    pending = result.current.observeMove(intent(["a"]));
  });
  await waitFor(() => expect(backend.startLinearMove).toHaveBeenCalled());
  rerender({ linked: false });
  expect(await pending).toMatchObject({ state: "running" });
});

test("a drop larger than one batch is sent as consecutive batches after each other", async () => {
  const backend = api();
  const started: MoveIntent[] = [];
  backend.startLinearMove.mockImplementation(async (next: MoveIntent) => {
    started.push(next);
    return snapshot({
      requestId: next.requestId,
      operationId: next.requestId,
      issues: next.issueIds.map((issueId) => ({ issueId, outcome: "moved" as const })),
    });
  });
  const { result } = renderHook(() =>
    useLinearMoveObserver(backend, "project", true, () => undefined),
  );
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalled());
  const ids = Array.from({ length: 150 }, (_, n) => `i${n}`);
  let moved: MoveSnapshot | undefined;
  await act(async () => {
    moved = await result.current.observeMove(intent(ids, { issueId: "x", before: false }));
  });
  expect(started.map((part) => part.issueIds.length)).toEqual([100, 50]);
  expect(started.map((part) => part.anchor)).toEqual([
    { issueId: "x", before: false },
    { issueId: "i99", before: false },
  ]);
  expect(new Set(started.map((part) => part.requestId)).size).toBe(2);
  expect(moved).toMatchObject({ state: "succeeded" });
  expect(moved!.issues).toHaveLength(150);

  // A later batch that cannot start leaves its issues failed, earlier ones moved.
  started.length = 0;
  backend.startLinearMove.mockImplementation(async (next: MoveIntent) => {
    started.push(next);
    if (started.length > 1) throw new Error("rate limited");
    return snapshot({
      requestId: next.requestId,
      issues: next.issueIds.map((issueId) => ({ issueId, outcome: "moved" as const })),
    });
  });
  await act(async () => {
    moved = await result.current.observeMove({
      ...intent(ids, null),
      requestId: "second",
    });
  });
  expect(started.map((part) => part.anchor)).toEqual([null, null]);
  expect(moved).toMatchObject({ state: "partial" });
  expect(moved!.issues.filter((i) => i.outcome === "failed")).toHaveLength(50);
});

test("a refused retry is reported and the move is read again", async () => {
  const backend = api();
  const failed = snapshot({ state: "failed", actions: ["retry", "review"], revision: 4 });
  backend.getLinearMove.mockImplementation(async () => failed);
  backend.retryLinearMove.mockImplementation(async () => {
    throw new Error("A newer move exists. Refresh the board.");
  });
  const { result } = renderHook(() =>
    useLinearMoveObserver(backend, "project", true, () => undefined),
  );
  await waitFor(() => expect(result.current.progress).toEqual(failed));
  const reviewed = snapshot({ state: "failed", actions: ["review"], revision: 5 });
  backend.getLinearMove.mockImplementation(async () => reviewed);
  await act(async () => {
    await result.current.retryMove();
  });
  expect(backend.retryLinearMove).toHaveBeenCalledWith("project", "op", 4);
  expect(mockToastError).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(result.current.progress).toEqual(reviewed));
});

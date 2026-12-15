import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { MoveIntent, MoveSnapshot } from "@orkestrator/protocol/contract/domains/kanban";
import { LINEAR_MOVE_LIMIT } from "@orkestrator/protocol/contract/domains/kanban/linear-order";
import { mockToastError } from "../../../../../tests/mocks/sonner";
import { LinearMoveStatus } from "./LinearMoveStatus";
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

/**
 * A backend that owns each drop: `start_linear_move` saves every card before
 * answering, and the batch settles later whether or not a board is watching.
 */
function owningBackend() {
  const backend = api();
  const rows = new Map<string, MoveSnapshot>();
  let latest = "";
  backend.startLinearMove.mockImplementation(async (next: MoveIntent) => {
    latest = next.requestId;
    const row = running({
      requestId: next.requestId,
      operationId: `op-${next.requestId}`,
      revision: 1,
      issues: next.issueIds.map((issueId) => ({ issueId, outcome: "pending" as const })),
    });
    rows.set(latest, row);
    return row;
  });
  backend.getLinearMove.mockImplementation(
    async (_project, request) => rows.get(request ?? latest) ?? null,
  );
  /** Settles the batch with every card moved except `unresolved`. */
  const settle = (requestId: string, unresolved: Record<string, "unknown" | "failed"> = {}) => {
    const row = rows.get(requestId)!;
    const issues = row.issues.map(({ issueId }) => ({
      issueId,
      outcome: unresolved[issueId] ?? ("moved" as const),
    }));
    const done = issues.every((i) => i.outcome === "moved");
    const state = done ? "succeeded" : "unknown";
    rows.set(requestId, {
      ...row,
      revision: 7,
      state,
      stage: state,
      actions: done ? [] : ["retry", "review"],
      issues,
    });
  };
  return { backend, settle };
}
const ids = (count: number) => Array.from({ length: count }, (_, n) => `i${n}`);

test("closing the board mid-drop still gives every card of a large drop a durable outcome", async () => {
  const { backend, settle } = owningBackend();
  const first = renderHook(() => useLinearMoveObserver(backend, "project", true, () => undefined));
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalled());
  let pending!: Promise<MoveSnapshot>;
  act(() => {
    pending = first.result.current.observeMove(intent(ids(101), { issueId: "x", before: false }));
  });
  await waitFor(() => expect(backend.startLinearMove).toHaveBeenCalled());
  // The whole drop, card 101 included, reached the backend as one batch.
  expect(backend.startLinearMove).toHaveBeenCalledTimes(1);
  expect(backend.startLinearMove.mock.calls[0]![0].issueIds).toEqual(ids(101));
  first.unmount();
  expect(await pending).toMatchObject({ state: "running" });
  // The backend finishes without a board watching.
  settle("request", { i100: "unknown" });
  const reopened = renderHook(() =>
    useLinearMoveObserver(backend, "project", true, () => undefined),
  );
  await waitFor(() => expect(reopened.result.current.progress?.state).toBe("unknown"));
  const progress = reopened.result.current.progress!;
  expect(progress.issues.map((i) => i.issueId)).toEqual(ids(101));
  expect(progress.issues.filter((i) => i.outcome !== "moved")).toEqual([
    { issueId: "i100", outcome: "unknown" },
  ]);
  expect(progress.actions).toContain("retry");
  expect(backend.startLinearMove).toHaveBeenCalledTimes(1);
});

test("an unresolved early card stays visible and retryable after the drop's later cards succeed", async () => {
  const { backend, settle } = owningBackend();
  const published: MoveSnapshot[] = [];
  const { result } = renderHook(() => {
    const observer = useLinearMoveObserver(backend, "project", true, () => undefined);
    if (observer.progress && published.at(-1) !== observer.progress)
      published.push(observer.progress);
    return observer;
  });
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalled());
  let pending!: Promise<MoveSnapshot>;
  act(() => {
    pending = result.current.observeMove(intent(ids(101), null));
  });
  await waitFor(() => expect(backend.startLinearMove).toHaveBeenCalled());
  // The first card is unconfirmed; every later one, card 101 included, moved.
  settle("request", { i0: "unknown" });
  let moved!: MoveSnapshot;
  await act(async () => {
    moved = await pending;
  });
  expect(moved).toMatchObject({ state: "unknown", operationId: "op-request", revision: 7 });
  // Every publication covers the whole drop under one operation.
  expect(published.map((row) => row.state)).toEqual(["running", "unknown"]);
  for (const row of published) {
    expect(row.operationId).toBe("op-request");
    expect(row.issues).toHaveLength(101);
  }
  const progress = result.current.progress!;
  render(<LinearMoveStatus move={progress} issues={[]} onRetry={() => undefined} />);
  expect(screen.getByText("Move incomplete · 100 of 101 moved")).toBeTruthy();
  expect(screen.getByText("Unconfirmed · i0")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Check and retry" })).toBeTruthy();
  await act(async () => {
    await result.current.retryMove();
  });
  // The retry addresses the drop's single operation at its settled revision.
  expect(backend.retryLinearMove).toHaveBeenCalledWith("project", "op-request", 7);
});

test("a drop over the batch limit is refused before anything is sent", async () => {
  const backend = api();
  const { result } = renderHook(() =>
    useLinearMoveObserver(backend, "project", true, () => undefined),
  );
  await waitFor(() => expect(backend.getLinearMove).toHaveBeenCalled());
  await expect(result.current.observeMove(intent(ids(LINEAR_MOVE_LIMIT + 1)))).rejects.toThrow(
    `Move at most ${LINEAR_MOVE_LIMIT} issues at once`,
  );
  expect(backend.startLinearMove).not.toHaveBeenCalled();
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

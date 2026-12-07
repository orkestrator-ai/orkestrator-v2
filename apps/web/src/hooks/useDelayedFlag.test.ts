import { afterEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, renderHook } from "@testing-library/react";
import { useDelayedFlag } from "./useDelayedFlag";

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

function render(active: boolean, minVisibleMs?: number) {
  return renderHook(
    ({ on }: { on: boolean }) =>
      useDelayedFlag(on, { delayMs: 200, ...(minVisibleMs === undefined ? {} : { minVisibleMs }) }),
    { initialProps: { on: active } },
  );
}

function advance(ms: number) {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

describe("useDelayedFlag", () => {
  test("stays false for a load shorter than the delay", () => {
    jest.useFakeTimers();
    const hook = render(true, 500);
    expect(hook.result.current).toBe(false);
    advance(150);
    hook.rerender({ on: false });
    expect(hook.result.current).toBe(false);
    advance(1_000);
    expect(hook.result.current).toBe(false);
  });

  test("turns true once the load has outlasted the delay", () => {
    jest.useFakeTimers();
    const hook = render(true);
    advance(199);
    expect(hook.result.current).toBe(false);
    advance(1);
    expect(hook.result.current).toBe(true);
  });

  test("stays true for the minimum time once shown, then turns false", () => {
    jest.useFakeTimers();
    const hook = render(true, 400);
    advance(200);
    expect(hook.result.current).toBe(true);
    advance(50);
    hook.rerender({ on: false });
    expect(hook.result.current).toBe(true);
    advance(300);
    expect(hook.result.current).toBe(true);
    advance(60);
    expect(hook.result.current).toBe(false);
  });

  test("ends with the load at once when there is no minimum", () => {
    jest.useFakeTimers();
    const hook = render(true);
    advance(200);
    expect(hook.result.current).toBe(true);
    hook.rerender({ on: false });
    expect(hook.result.current).toBe(false);
    // A later load waits out the delay again.
    hook.rerender({ on: true });
    expect(hook.result.current).toBe(false);
    advance(200);
    expect(hook.result.current).toBe(true);
  });

  test("a different attempt restarts the timer even during the original delay", () => {
    jest.useFakeTimers();
    const hook = renderHook(
      ({ target }) => useDelayedFlag(true, { delayMs: 200, attemptKey: target }),
      { initialProps: { target: "A" } },
    );
    advance(150);
    hook.rerender({ target: "B" });
    advance(100);
    expect(hook.result.current).toBe(false);
    advance(100);
    expect(hook.result.current).toBe(true);
  });

  test("a load that lasts past the minimum ends when it ends", () => {
    jest.useFakeTimers();
    const hook = render(true, 100);
    advance(200);
    advance(1_000);
    expect(hook.result.current).toBe(true);
    hook.rerender({ on: false });
    advance(0);
    expect(hook.result.current).toBe(false);
  });
});

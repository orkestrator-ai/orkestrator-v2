import { afterEach, expect, test } from "bun:test";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { PointerEvent } from "react";
import {
  CLICK_SUPPRESSION_MS,
  getLongPressTimingsForTests,
  LONG_PRESS_MS,
  restoreLongPressTimingsForTests,
  setLongPressTimingsForTests,
  useLongPressAction,
} from "./useLongPressAction";

afterEach(cleanup);
afterEach(() => {
  restoreLongPressTimingsForTests();
});

test("defaults to the production long-press and click-suppression timings", () => {
  expect(LONG_PRESS_MS).toBe(550);
  expect(CLICK_SUPPRESSION_MS).toBe(1_000);
  expect(getLongPressTimingsForTests()).toEqual({
    pressMs: LONG_PRESS_MS,
    suppressionMs: CLICK_SUPPRESSION_MS,
  });
});

test("restores the production timings after a test override", () => {
  setLongPressTimingsForTests(15, 20);
  expect(getLongPressTimingsForTests()).toEqual({ pressMs: 15, suppressionMs: 20 });
  restoreLongPressTimingsForTests();
  expect(getLongPressTimingsForTests()).toEqual({
    pressMs: LONG_PRESS_MS,
    suppressionMs: CLICK_SUPPRESSION_MS,
  });
});

test("suppresses the click a long press leaves behind, but not the next press's own", async () => {
  setLongPressTimingsForTests(1, 60_000);
  let held = 0;
  const { result } = renderHook(() => useLongPressAction(() => (held += 1)));
  const press = () =>
    result.current.handlers.onPointerDown({
      pointerType: "touch",
      clientX: 0,
      clientY: 0,
    } as PointerEvent<HTMLElement>);
  press();
  await waitFor(() => expect(held).toBe(1));
  result.current.handlers.onPointerUp();
  expect(result.current.shouldSuppressClick()).toBe(true);

  press();
  await waitFor(() => expect(held).toBe(2));
  result.current.handlers.onPointerUp();
  // No click followed that hold. A tap within the window is a tap.
  press();
  result.current.handlers.onPointerUp();
  expect(result.current.shouldSuppressClick()).toBe(false);
});

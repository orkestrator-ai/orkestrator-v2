import { afterEach, describe, expect, test } from "bun:test";
import { act, renderHook } from "@testing-library/react";
import {
  TERMINAL_RENDERER_STORAGE_KEY,
  type TerminalWebglRenderer,
  type WebglTerminalLike,
} from "@/lib/terminal-webgl-renderer";
import { useTerminalWebglRenderer } from "./use-terminal-webgl-renderer";

function recordingRenderer() {
  const events: string[] = [];
  const renderer: TerminalWebglRenderer = {
    metrics: { attached: 0, released: 0, contextLosses: 0, active: 0, unavailable: false },
    claim(terminal) {
      const name = (terminal as unknown as { name: string }).name;
      events.push(`claim:${name}`);
      return () => events.push(`release:${name}`);
    },
    dispose() {},
  };
  return { events, renderer: () => renderer };
}

const terminal = (name: string) => ({ name }) as unknown as WebglTerminalLike;

afterEach(() => {
  localStorage.removeItem(TERMINAL_RENDERER_STORAGE_KEY);
});

describe("useTerminalWebglRenderer", () => {
  test("does nothing while the switch is off", () => {
    const { events, renderer } = recordingRenderer();
    const hook = renderHook(() => useTerminalWebglRenderer(terminal("a"), true, renderer));
    hook.unmount();
    expect(events).toEqual([]);
  });

  test("claims only while focused and shown, and releases when hidden or unmounted", () => {
    localStorage.setItem(TERMINAL_RENDERER_STORAGE_KEY, "webgl");
    const { events, renderer } = recordingRenderer();
    const shown = terminal("a");
    const hook = renderHook(({ focused }) => useTerminalWebglRenderer(shown, focused, renderer), {
      initialProps: { focused: false },
    });
    expect(events).toEqual([]);
    act(() => hook.rerender({ focused: true }));
    expect(events).toEqual(["claim:a"]);
    act(() => hook.rerender({ focused: false }));
    expect(events).toEqual(["claim:a", "release:a"]);
    act(() => hook.rerender({ focused: true }));
    hook.unmount();
    expect(events).toEqual(["claim:a", "release:a", "claim:a", "release:a"]);
  });

  test("reads the switch at mount, as the other terminal switches do", () => {
    const { events, renderer } = recordingRenderer();
    const hook = renderHook(() => useTerminalWebglRenderer(terminal("a"), true, renderer));
    localStorage.setItem(TERMINAL_RENDERER_STORAGE_KEY, "webgl");
    hook.rerender();
    expect(events).toEqual([]);
    hook.unmount();
  });
});

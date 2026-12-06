import { describe, expect, mock, test } from "bun:test";
import type { MacOsPermissionsStatus } from "@orkestrator/protocol/macos-permissions";
import { startMacOsPermissionGate } from "../electron/macos-permission-gate.js";

const GRANTED: MacOsPermissionsStatus = { supported: true, missing: [] };
const MISSING: MacOsPermissionsStatus = {
  supported: true,
  missing: [
    {
      id: "documents",
      label: "Documents folder",
      settingsPane: "files-and-folders",
      required: true,
    },
  ],
};

function fakeSplash(firstPaint = Promise.resolve(true)) {
  const window = {
    closed: false,
    firstPaint,
    close: mock(() => (window.closed = true)),
    isDestroyed: () => window.closed,
  };
  return window;
}

function manualTimers() {
  const pending = new Map<number, () => void>();
  let next = 1;
  return {
    setTimer: (callback: () => void) => {
      const id = next++;
      pending.set(id, callback);
      return id;
    },
    clearTimer: (id: unknown) => pending.delete(id as number),
    fire: () => {
      for (const [id, callback] of Array.from(pending)) {
        pending.delete(id);
        callback();
      }
    },
    get pending() {
      return pending.size;
    },
  };
}

describe("macOS permission gate", () => {
  test("a fast probe with every permission granted builds no splash", async () => {
    const timers = manualTimers();
    const createSplash = mock(async () => fakeSplash());
    const gate = startMacOsPermissionGate({
      probe: async () => GRANTED,
      createSplash,
      ...timers,
    });
    await gate.settled;
    timers.fire();
    expect(createSplash).not.toHaveBeenCalled();
    expect(timers.pending).toBe(0);
  });

  test("a probe still running after the delay (a prompt is open) shows the splash until it settles", async () => {
    const timers = manualTimers();
    const splash = fakeSplash();
    const createSplash = mock(async () => splash);
    let finish!: (status: MacOsPermissionsStatus) => void;
    const gate = startMacOsPermissionGate({
      probe: () => new Promise((resolve) => (finish = resolve)),
      createSplash,
      ...timers,
    });
    timers.fire();
    expect(createSplash).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(splash.closed).toBe(false);
    finish(GRANTED);
    await gate.settled;
    expect(splash.close).toHaveBeenCalledTimes(1);
  });

  test("a fast denial keeps the splash open through load, paint and its visible interval", async () => {
    const timers = manualTimers();
    const load = Promise.withResolvers<ReturnType<typeof fakeSplash>>();
    const paint = Promise.withResolvers<boolean>();
    const splash = fakeSplash(paint.promise);
    const waitingForPaint = Promise.withResolvers<void>();
    const waitingWhileVisible = Promise.withResolvers<void>();
    const gate = startMacOsPermissionGate({
      probe: async () => MISSING,
      createSplash: () => load.promise,
      ...timers,
      setTimer(callback, ms) {
        if (ms === 2_000) waitingForPaint.resolve();
        else if (ms === 300 && timers.pending === 1) waitingWhileVisible.resolve();
        return timers.setTimer(callback);
      },
    });
    try {
      load.resolve(splash);
      await waitingForPaint.promise;
      expect(splash.close).not.toHaveBeenCalled();
      paint.resolve(true);
      await waitingWhileVisible.promise;
      expect(splash.close).not.toHaveBeenCalled();
      timers.fire();
      await gate.settled;
      expect(splash.close).toHaveBeenCalledTimes(1);
    } finally {
      gate.dispose();
    }
  });

  test("a failing probe rejects the gate after closing the splash, without an unhandled rejection", async () => {
    const timers = manualTimers();
    const splash = fakeSplash();
    let fail!: (error: Error) => void;
    const gate = startMacOsPermissionGate({
      probe: () => new Promise((_resolve, reject) => (fail = reject)),
      createSplash: async () => splash,
      ...timers,
    });
    timers.fire();
    fail(new Error("probe failed"));
    // Nothing awaits the gate yet, as while the toolchain check runs.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(gate.settled).rejects.toThrow("probe failed");
    expect(splash.closed).toBe(true);
  });

  test("dispose closes a splash and stops a later one being created", async () => {
    const timers = manualTimers();
    const createSplash = mock(async () => fakeSplash());
    const gate = startMacOsPermissionGate({
      probe: () => new Promise<MacOsPermissionsStatus>(() => undefined),
      createSplash,
      ...timers,
    });
    gate.dispose();
    timers.fire();
    expect(createSplash).not.toHaveBeenCalled();
  });

  test("a splash that fails to load is reported and does not block the gate", async () => {
    const timers = manualTimers();
    const onSplashError = mock(() => undefined);
    const gate = startMacOsPermissionGate({
      probe: async () => MISSING,
      createSplash: async () => {
        throw new Error("preload failed");
      },
      onSplashError,
      ...timers,
    });
    await gate.settled;
    expect(onSplashError).toHaveBeenCalledTimes(1);
  });
});

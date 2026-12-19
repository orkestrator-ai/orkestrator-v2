import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "events";
import {
  flushProcessWarnings,
  recordReactAndTimerWarnings,
  type WarningRecorder,
} from "./react-warning-guard";

// Bun raises a process "warning" event for an oversized timer delay and also
// prints it. A private emitter carries the same event without the printing.
const processWarnings = new EventEmitter();
function emitProcessWarning(name: string, message: string) {
  const warning = new Error(message);
  warning.name = name;
  processWarnings.emit("warning", warning);
}

describe("recordReactAndTimerWarnings", () => {
  let recorder: WarningRecorder | undefined;
  afterEach(() => {
    recorder?.dispose();
    recorder = undefined;
  });

  test("records React act warnings and still forwards them to the console", () => {
    const forwarded: unknown[][] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => {
      forwarded.push(args);
    };
    try {
      recorder = recordReactAndTimerWarnings();
      console.error(
        "An update to %s inside a test was not wrapped in act(...).\n\nWhen testing…",
        "Composer",
      );
      console.error("Something unrelated failed");
      expect(recorder.take()).toEqual([
        "An update to Composer inside a test was not wrapped in act(...).",
      ]);
      expect(forwarded).toHaveLength(2);
      expect(recorder.take()).toEqual([]);
    } finally {
      recorder?.dispose();
      recorder = undefined;
      console.error = originalError;
    }
  });

  test("records a timer overflow warning and ignores other process warnings", async () => {
    recorder = recordReactAndTimerWarnings({ warnings: processWarnings });
    emitProcessWarning("SomeOtherWarning", "unrelated");
    emitProcessWarning("TimeoutOverflowWarning", "1099511627776 does not fit");
    await flushProcessWarnings();
    const found = recorder.take();
    expect(found).toHaveLength(1);
    expect(found[0]).toStartWith("TimeoutOverflowWarning:");
  });

  test("dispose restores console.error and stops listening", async () => {
    const before = console.error;
    recorder = recordReactAndTimerWarnings({ warnings: processWarnings });
    expect(console.error).not.toBe(before);
    recorder.dispose();
    expect(console.error).toBe(before);
    emitProcessWarning("TimeoutOverflowWarning", "1099511627776 does not fit");
    await flushProcessWarnings();
    expect(recorder.take()).toEqual([]);
    expect(processWarnings.listenerCount("warning")).toBe(0);
  });
});

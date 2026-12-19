import { afterEach, beforeEach } from "bun:test";

/**
 * React's warnings for a state update that ran outside `act`, or for a
 * testing environment `act` cannot see.
 */
const ACT_WARNING = /not wrapped in act\(|not configured to support act\(|inside an `act` scope/;

export interface WarningRecorder {
  /** Returns the warnings seen since the last call and forgets them. */
  take(): string[];
  /** Puts `console.error` back and stops listening for process warnings. */
  dispose(): void;
}

/** Fills `%s`-style placeholders the way `console` does, enough to name the component. */
function formatConsoleArgs(args: unknown[]): string {
  const [first, ...rest] = args;
  if (typeof first !== "string") return args.map((arg) => String(arg)).join(" ");
  const remaining = [...rest];
  const formatted = first.replace(/%[sdifoOc]/g, (token) =>
    remaining.length > 0 ? String(remaining.shift()) : token,
  );
  return [formatted, ...remaining.map((arg) => String(arg))].join(" ");
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  return line.length > 300 ? `${line.slice(0, 300)}…` : line;
}

/**
 * Records React `act` warnings and `TimeoutOverflowWarning`s. Every
 * `console.error` call still reaches the console, so nothing is hidden from
 * the test output.
 *
 * Bun emits `TimeoutOverflowWarning` as a process `warning` event on a later
 * tick, not through `console`, when a timer delay exceeds 2^31-1 ms and is cut
 * to 1 ms.
 */
export function recordReactAndTimerWarnings(
  options: {
    /** Where process warnings arrive; tests of this helper pass their own emitter. */
    warnings?: Pick<NodeJS.EventEmitter, "on" | "off">;
  } = {},
): WarningRecorder {
  const warnings = options.warnings ?? process;
  const found: string[] = [];
  const originalError = console.error;
  const recordingError = (...args: unknown[]) => {
    const text = formatConsoleArgs(args);
    if (ACT_WARNING.test(text)) found.push(firstLine(text));
    originalError.apply(console, args);
  };
  const onWarning = (warning: Error) => {
    if (warning.name === "TimeoutOverflowWarning") {
      found.push(`${warning.name}: ${firstLine(warning.message)}`);
    }
  };
  console.error = recordingError;
  warnings.on("warning", onWarning);
  return {
    take: () => found.splice(0),
    dispose: () => {
      if (console.error === recordingError) console.error = originalError;
      warnings.off("warning", onWarning);
    },
  };
}

/** Waits for process `warning` events queued on the next tick to be delivered. */
export function flushProcessWarnings(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/**
 * Fails each test in the calling `describe` that produced a React `act`
 * warning or a `TimeoutOverflowWarning`. The test runner discards passing
 * output, so without this a returning warning would pass unnoticed.
 *
 * Call it after the suite's own `afterEach`: Bun runs `afterEach` hooks in
 * registration order, so the check then also covers unmount and teardown.
 */
export function useNoReactActOrTimerWarnings(): void {
  let recorder: WarningRecorder | undefined;
  beforeEach(() => {
    recorder = recordReactAndTimerWarnings();
  });
  afterEach(async () => {
    await flushProcessWarnings();
    const found = recorder?.take() ?? [];
    recorder?.dispose();
    recorder = undefined;
    if (found.length > 0) {
      throw new Error(
        `Test produced ${found.length} React act or timer overflow warning(s):\n${found.join("\n")}`,
      );
    }
  });
}

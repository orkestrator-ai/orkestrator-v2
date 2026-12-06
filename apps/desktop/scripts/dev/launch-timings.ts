/**
 * Reads the desktop's launch timing marks from a `dev:test` profile's
 * `electron.log` (efficiency plan item 3001; `electron/launch-timeline.ts`).
 *
 * The marks are content-free log lines, written as
 * `[desktop.launch] complete main-evaluated=173 … totalMs=3142`; the backend's
 * `path.discovered` line adds how long its login shell took. Nothing else in
 * the log is read or kept.
 */

export type LaunchTiming = {
  /** Milliseconds since the Electron main process started, by stage. */
  stages: Record<string, number>;
  totalMs: number;
  /** How long the backend's login shell took, when its line was found. */
  loginShellMs?: number;
  /** How long the desktop waited for the toolchain check, when found. */
  toolchainPrepareMs?: number;
};

const STAGE_NAME = /^[a-z][a-z0-9.-]{0,63}$/;
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9.-]{0,63}$/;

function numericFields(text: string): Record<string, number> {
  const fields: Record<string, number> = {};
  for (const pair of text.trim().split(/\s+/)) {
    const separator = pair.indexOf("=");
    if (separator <= 0) continue;
    const key = pair.slice(0, separator);
    const value = Number(pair.slice(separator + 1));
    if (FIELD_NAME.test(key) && Number.isFinite(value)) fields[key] = value;
  }
  return fields;
}

function fieldsAfter(line: string, prefix: string): Record<string, number> | null {
  const start = line.indexOf(prefix);
  return start === -1 ? null : numericFields(line.slice(start + prefix.length));
}

/**
 * The launch recorded in a log, or null when it has not finished (no
 * `complete` line yet). A log holds one launch: `dev:test` truncates it on start.
 */
export function parseLaunchTiming(log: string): LaunchTiming | null {
  let complete: Record<string, number> | null = null;
  let loginShellMs: number | undefined;
  let toolchainPrepareMs: number | undefined;
  for (const line of log.split("\n")) {
    const launch = fieldsAfter(line, "[desktop.launch] complete ");
    if (launch && complete === null) complete = launch;
    const path = fieldsAfter(line, "path.discovered ");
    if (path?.loginShellMs !== undefined && loginShellMs === undefined) {
      loginShellMs = path.loginShellMs;
    }
    const toolchain = fieldsAfter(line, "[toolchain] prepare.ready ");
    if (toolchain?.durationMs !== undefined && toolchainPrepareMs === undefined) {
      toolchainPrepareMs = toolchain.durationMs;
    }
  }
  if (!complete || complete.totalMs === undefined) return null;
  const { totalMs, ...rest } = complete;
  const stages: Record<string, number> = {};
  for (const [stage, atMs] of Object.entries(rest)) {
    if (STAGE_NAME.test(stage)) stages[stage] = atMs;
  }
  return {
    stages,
    totalMs: totalMs!,
    ...(loginShellMs === undefined ? {} : { loginShellMs }),
    ...(toolchainPrepareMs === undefined ? {} : { toolchainPrepareMs }),
  };
}

export type StageSummary = { median: number; min: number; max: number };

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]!
    : Math.round((sorted[middle - 1]! + sorted[middle]!) / 2);
}

function summarise(values: readonly number[]): StageSummary {
  return { median: median(values), min: Math.min(...values), max: Math.max(...values) };
}

/**
 * Per stage: when it was reached (`atMs`) and how long the step into it took
 * (`stepMs`, from the previous stage in launch order), over several launches.
 */
export function summariseLaunchTimings(timings: readonly LaunchTiming[]): {
  runs: number;
  totalMs: StageSummary;
  stages: Array<{ stage: string; atMs: StageSummary; stepMs: StageSummary }>;
  loginShellMs?: StageSummary;
  toolchainPrepareMs?: StageSummary;
} {
  if (timings.length === 0) throw new Error("No launches to summarise");
  const order: string[] = [];
  for (const timing of timings) {
    const stages = Object.entries(timing.stages).sort((left, right) => left[1] - right[1]);
    for (const [stage] of stages) if (!order.includes(stage)) order.push(stage);
  }
  const stages = order.map((stage, index) => {
    const at: number[] = [];
    const step: number[] = [];
    for (const timing of timings) {
      const value = timing.stages[stage];
      if (value === undefined) continue;
      at.push(value);
      const previous = order
        .slice(0, index)
        .map((name) => timing.stages[name])
        .filter((entry): entry is number => entry !== undefined);
      step.push(value - (previous.length > 0 ? Math.max(...previous) : 0));
    }
    return { stage, atMs: summarise(at), stepMs: summarise(step) };
  });
  const login = timings.flatMap((timing) =>
    timing.loginShellMs === undefined ? [] : [timing.loginShellMs],
  );
  const toolchain = timings.flatMap((timing) =>
    timing.toolchainPrepareMs === undefined ? [] : [timing.toolchainPrepareMs],
  );
  return {
    runs: timings.length,
    totalMs: summarise(timings.map((timing) => timing.totalMs)),
    stages,
    ...(login.length > 0 ? { loginShellMs: summarise(login) } : {}),
    ...(toolchain.length > 0 ? { toolchainPrepareMs: summarise(toolchain) } : {}),
  };
}

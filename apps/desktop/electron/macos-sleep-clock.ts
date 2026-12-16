import { spawnSync } from "node:child_process";

/** One awake reading bracketed by continuous readings, all in nanoseconds. */
export interface ClockBracket {
  before: bigint;
  awake: bigint;
  after: bigint;
}

/** A wider bracket leaves the midpoint too uncertain to use. */
export const MAX_CLOCK_BRACKET_WIDTH_NS = 100_000n;

/** How many brackets the child takes, so one preempted reading doesn't lose the sample. */
export const CLOCK_BRACKET_COUNT = 5;

// Bracket each awake reading with continuous readings in the same Bun process
// and print the raw readings. The parent picks the tightest valid bracket, so
// the selection is testable without a real clock.
const sampleClocks = `
import { dlopen } from "bun:ffi";
const { symbols: { clock_gettime_nsec_np: read } } = dlopen("/usr/lib/libSystem.B.dylib", {
  clock_gettime_nsec_np: { args: ["i32"], returns: "u64" },
});
const CLOCK_MONOTONIC_RAW = 4;
const CLOCK_UPTIME_RAW = 8;
const lines = [];
for (let i = 0; i < ${CLOCK_BRACKET_COUNT}; i++) {
  const before = BigInt(read(CLOCK_MONOTONIC_RAW));
  const awake = BigInt(read(CLOCK_UPTIME_RAW));
  const after = BigInt(read(CLOCK_MONOTONIC_RAW));
  lines.push(before + " " + awake + " " + after);
}
process.stdout.write(lines.join("\\n"));
`;

/** Parses the child's `before awake after` lines, ignoring any line that isn't one. */
export function parseClockBrackets(output: string): ClockBracket[] {
  const brackets: ClockBracket[] = [];
  for (const line of output.split("\n")) {
    const match = /^(\d+) (\d+) (\d+)$/.exec(line.trim());
    if (!match) continue;
    brackets.push({
      before: BigInt(match[1]!),
      awake: BigInt(match[2]!),
      after: BigInt(match[3]!),
    });
  }
  return brackets;
}

/**
 * Cumulative sleep in milliseconds from the tightest valid bracket. The
 * midpoint error is bounded by half the bracket width; brackets with a zero
 * reading, a negative width or a width of `MAX_CLOCK_BRACKET_WIDTH_NS` or more
 * are rejected, and `null` means none qualified.
 */
export function sleepOffsetMsFromBrackets(brackets: readonly ClockBracket[]): number | null {
  let bestWidth = MAX_CLOCK_BRACKET_WIDTH_NS;
  let offset: bigint | null = null;
  for (const { before, awake, after } of brackets) {
    const width = after - before;
    if (before > 0n && awake > 0n && width >= 0n && width < bestWidth) {
      bestWidth = width;
      offset = (before + after) / 2n - awake;
    }
  }
  return offset === null ? null : Number(offset) / 1e6;
}

/** Cumulative host sleep in milliseconds, available independently of power event delivery. */
export function readMacOsSleepOffsetMs(bunPath: string): number | null {
  if (process.platform !== "darwin") return null;
  const sample = spawnSync(
    bunPath,
    ["--config=/dev/null", "--no-env-file", "--no-install", "--eval", sampleClocks],
    {
      cwd: "/",
      env: { PATH: process.env.PATH },
      encoding: "utf8",
      maxBuffer: 4_096,
      timeout: 250,
      killSignal: "SIGKILL",
    },
  );
  if (sample.status !== 0 || !sample.stdout) return null;
  return sleepOffsetMsFromBrackets(parseClockBrackets(sample.stdout));
}

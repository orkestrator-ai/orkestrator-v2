import { spawnSync } from "node:child_process";

// Bracket each awake reading with continuous readings in the same Bun process.
// Its midpoint error is bounded by half the bracket width. Use the tightest
// of a small batch so preemption during one reading doesn't lose the sample.
const sampleClocks = `
import { dlopen } from "bun:ffi";
const { symbols: { clock_gettime_nsec_np: read } } = dlopen("/usr/lib/libSystem.B.dylib", {
  clock_gettime_nsec_np: { args: ["i32"], returns: "u64" },
});
const CLOCK_MONOTONIC_RAW = 4;
const CLOCK_UPTIME_RAW = 8;
let bestWidth = 100_000n;
let offset = null;
for (let i = 0; i < 5; i++) {
  const before = BigInt(read(CLOCK_MONOTONIC_RAW));
  const awake = BigInt(read(CLOCK_UPTIME_RAW));
  const after = BigInt(read(CLOCK_MONOTONIC_RAW));
  const width = after - before;
  if (before > 0n && awake > 0n && width >= 0n && width < bestWidth) {
    bestWidth = width;
    offset = (before + after) / 2n - awake;
  }
}
if (offset !== null) process.stdout.write(String(Number(offset) / 1e6));
`;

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
  const value = sample.stdout?.trim();
  if (sample.status !== 0 || !value) return null;
  const offset = Number(value);
  return Number.isFinite(offset) ? offset : null;
}

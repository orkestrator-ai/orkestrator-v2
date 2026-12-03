import { spawnSync } from "node:child_process";

// The desktop ships Bun. Read both Darwin clocks in that process so the
// interval between samples excludes process startup and scheduling delays.
const sampleClocks = `
import { dlopen } from "bun:ffi";
const { symbols: { clock_gettime_nsec_np: read } } = dlopen("/usr/lib/libSystem.B.dylib", {
  clock_gettime_nsec_np: { args: ["i32"], returns: "u64" },
});
const CLOCK_MONOTONIC_RAW = 4;
const CLOCK_UPTIME_RAW = 8;
const before = BigInt(read(CLOCK_MONOTONIC_RAW));
const awake = BigInt(read(CLOCK_UPTIME_RAW));
const after = BigInt(read(CLOCK_MONOTONIC_RAW));
if (before > 0n && awake > 0n && after >= before && after - before < 100_000n) {
  process.stdout.write(String(Number((before + after) / 2n - awake) / 1e6));
}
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

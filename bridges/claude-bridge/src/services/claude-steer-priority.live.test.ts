import { expect, test } from "bun:test";
import { join } from "node:path";
import {
  STEER_PRIORITY_FIXTURE_PATH,
  STEER_PRIORITY_RESULT_SENTINEL,
} from "./claude-steer-priority.live-probe.js";

// Runs the pinned Claude CLI for real (no credentials, a loopback model) and
// compares what a mid-turn message does to a running command with the
// committed recording the bridge's steering is built on. Slow tier. When a
// CLI bump changes it, read the difference, adapt `claude-steer-delivery.ts`
// and `claude-steer-background.ts`, then record again with `--write`.
test("a message sent while a command runs behaves as recorded", async () => {
  const packageRoot = join(import.meta.dir, "..", "..");
  // The session-manager suites mock the SDK module-wide, so the probe runs
  // in a clean process.
  const probe = Bun.spawn(
    [process.execPath, join(import.meta.dir, "claude-steer-priority.live-probe.ts")],
    { cwd: packageRoot, env: process.env, stdout: "pipe", stderr: "pipe" },
  );
  const deadline = setTimeout(() => probe.kill(), 90_000);
  let stdout: string;
  let stderr: string;
  try {
    [stdout, stderr] = await Promise.all([
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
  } finally {
    clearTimeout(deadline);
    if (probe.exitCode === null) probe.kill();
  }
  expect(probe.exitCode, stderr).toBe(0);
  const line = stdout
    .split("\n")
    .find((candidate) => candidate.startsWith(STEER_PRIORITY_RESULT_SENTINEL));
  if (!line) throw new Error(`Probe stdout had no result line:\n${stdout}`);
  const { scenarios } = JSON.parse(line.slice(STEER_PRIORITY_RESULT_SENTINEL.length));
  expect(scenarios).toEqual((await Bun.file(STEER_PRIORITY_FIXTURE_PATH).json()).scenarios);
}, 120_000);

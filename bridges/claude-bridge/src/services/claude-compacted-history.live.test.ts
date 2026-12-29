import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMPACTED_HISTORY_RESULT_SENTINEL,
  type CompactedHistoryResult,
} from "./claude-compacted-history.live-probe.js";

// Runs the pinned Claude CLI for real (no credentials, a loopback model),
// has it compact a conversation twice in the middle of a turn and once
// between turns, and pages the rollout it wrote back to the first prompt with
// the bridge's own reader. `earlier-history.test.ts` covers the reader's cases
// on rollouts it writes itself; only this shows that the CLI still writes
// them that way. Runs in the slow tier (`mise run test:slow`) and CI.
test("a conversation the real CLI compacted pages back to its first prompt", async () => {
  const packageRoot = join(import.meta.dir, "..", "..");
  const probePath = join(import.meta.dir, "claude-compacted-history.live-probe.ts");
  // The session-manager suites mock the SDK module-wide, so the probe runs
  // in a clean process. It handles SIGTERM itself so a timeout closes its CLI.
  const probe = Bun.spawn([process.execPath, probePath], {
    cwd: packageRoot,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => probe.kill(), 90_000);
  let stdout = "";
  let stderr = "";
  let exitCode: number;
  try {
    [stdout, stderr, exitCode] = await Promise.all([
      new Response(probe.stdout).text(),
      new Response(probe.stderr).text(),
      probe.exited,
    ]);
  } finally {
    clearTimeout(deadline);
    if (probe.exitCode === null) probe.kill();
  }
  expect(exitCode, stderr).toBe(0);
  const line = stdout
    .split("\n")
    .find((candidate) => candidate.startsWith(COMPACTED_HISTORY_RESULT_SENTINEL));
  if (!line) {
    throw new Error(`Probe stdout had no ${COMPACTED_HISTORY_RESULT_SENTINEL} line:\n${stdout}`);
  }
  const result = JSON.parse(
    line.slice(COMPACTED_HISTORY_RESULT_SENTINEL.length),
  ) as CompactedHistoryResult;

  // The scenario happened: otherwise the reads below prove nothing.
  expect(result.compactions.map((compaction) => compaction.trigger)).toEqual([
    "auto",
    "auto",
    "manual",
  ]);
  // The shape the reader's fallback exists for. If a bump records the logical
  // parent after all, this fails: drop the expectation, keep the fallback for
  // rollouts already written.
  expect(result.compactions.slice(0, 2).map((entry) => entry.logicalParentRecorded)).toEqual([
    false,
    false,
  ]);
  expect(result.reachedStart).toBe(true);
  expect(result.blocks).toHaveLength(3);
  expect(result.missing).toEqual([]);
  expect(result.duplicateRows).toBe(0);
  // The notes given back after each compaction: whole, though longer than one
  // hook may add, in the middle of the turn, and in no frame a reader sees.
  expect(result.notes.requests).toBeGreaterThan(2);
  expect(result.notes.whole, JSON.stringify(result.notes)).toBe(result.notes.requests);
  expect(result.notesInFrames).toBe(false);
}, 120_000);

test("the probe refuses a CLI inside the real data directory before it starts anything", async () => {
  const root = await mkdtemp(join(tmpdir(), "claude-compacted-history-guard-"));
  try {
    const temporary = join(root, "tmp");
    const config = join(root, "config");
    await mkdir(temporary);
    const probe = Bun.spawn(
      [process.execPath, join(import.meta.dir, "claude-compacted-history.live-probe.ts")],
      {
        cwd: join(import.meta.dir, "..", ".."),
        // The default data directory resolves under this home on every
        // platform; the CLI named does not exist, so nothing could run.
        env: {
          PATH: process.env.PATH,
          HOME: root,
          XDG_CONFIG_HOME: config,
          TMPDIR: temporary,
          CLAUDE_CLI_PATH:
            process.platform === "darwin"
              ? join(
                  root,
                  "Library",
                  "Application Support",
                  "orkestrator-v2",
                  "toolchains",
                  "claude",
                )
              : join(config, "orkestrator-v2", "toolchains", "claude"),
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const [stderr, exitCode] = await Promise.all([new Response(probe.stderr).text(), probe.exited]);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("real Orkestrator data directory");
    expect(await readdir(temporary)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

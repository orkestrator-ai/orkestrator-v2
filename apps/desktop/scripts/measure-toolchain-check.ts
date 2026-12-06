/**
 * Times the desktop's launch toolchain check on a stopped `dev:test` profile's
 * installed toolchains (efficiency plan item 3001, finding D-9), without
 * starting the app. `dev:test`'s launcher runs its own check before Electron,
 * so a launch measurement cannot show the weekly full check; this one can.
 *
 *   bun apps/desktop/scripts/measure-toolchain-check.ts --profile <name> \
 *     --platforms claude --runs 3
 *
 * For each run it times the desktop's launch check as it stands
 * (`preparePinnedToolchains`), first with the stamps current and then with a
 * full check due (the stamp file's last full check moved eight days back).
 * Only the named profile's toolchain directory is read and its stamp file
 * rewritten; nothing is downloaded when the profile's tools are installed.
 */
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { ensurePinnedToolchains } from "@orkestrator/toolchain/manager";
import { pinnedArtifactsForPlatforms } from "@orkestrator/toolchain/manifest";
import { preparePinnedToolchains } from "../electron/toolchain-startup.js";

function argumentValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

const STAMPS_AGE_MS = 8 * 24 * 60 * 60 * 1_000;

export async function measureToolchainCheckPairs(options: {
  runs: number;
  now(): number;
  setFullCheckAt(value: number): Promise<void>;
  timeCheck(): Promise<{ durationMs: number; deferred: boolean }>;
}) {
  const current: number[] = [];
  const due: number[] = [];
  for (let run = 0; run < options.runs; run += 1) {
    const now = options.now();
    await options.setFullCheckAt(now);
    const fresh = await options.timeCheck();
    if (fresh.deferred) throw new Error("Current stamps unexpectedly deferred a full check");
    current.push(fresh.durationMs);
    await options.setFullCheckAt(now - STAMPS_AGE_MS);
    const aged = await options.timeCheck();
    if (!aged.deferred) throw new Error("Aged stamps did not defer the due full check");
    due.push(aged.durationMs);
  }
  return { current, due };
}

async function writeStamps(stampPath: string, contents: string): Promise<void> {
  const staged = `${stampPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(staged, contents, { flag: "wx", mode: 0o600 });
    await rename(staged, stampPath);
  } finally {
    await rm(staged, { force: true });
  }
}

async function main(): Promise<void> {
  const profile = argumentValue("--profile");
  const runs = Number(argumentValue("--runs") ?? "3");
  const platforms = (argumentValue("--platforms") ?? "claude").split(",");
  if (!profile || !Number.isInteger(runs) || runs < 1) {
    console.error(
      "Usage: measure-toolchain-check.ts --profile <name> [--platforms claude] [--runs 3]",
    );
    process.exit(2);
  }

  const status = spawnSync(
    "bun",
    [path.join(import.meta.dir, "dev-status.ts"), "--profile", profile, "--json"],
    { encoding: "utf8" },
  );
  const { dataDir, live } = JSON.parse(status.stdout) as {
    dataDir?: string;
    live?: Record<string, boolean>;
  };
  if (!dataDir) throw new Error("The profile has no data directory; start it once first");
  if (!live || Object.values(live).some(Boolean)) throw new Error("Stop the profile first");
  const stampPath = path.join(dataDir, "toolchains", ".verified-stamps.json");
  const artifacts = pinnedArtifactsForPlatforms(platforms);

  const original = await readFile(stampPath, "utf8");
  const fetchImpl = async () => {
    throw new Error("Install the benchmark toolchain set before measuring it");
  };
  async function timeLaunchCheck() {
    let deferred = false;
    const startedAt = performance.now();
    const binDir = await preparePinnedToolchains({
      dataDir: dataDir!,
      ensure: async (options) => {
        const result = await ensurePinnedToolchains(options);
        if (result.omitted?.length) throw new Error("Benchmark toolchain set is incomplete");
        return result;
      },
      fetchImpl,
      onProgress: () => undefined,
      showMessageBox: async () => ({ response: 1 }),
      quit: () => undefined,
      logError: (error) => console.error(error instanceof Error ? error.message : error),
      onPeriodicFullCheckDeferred: () => {
        deferred = true;
      },
      artifacts,
      interactive: false,
    });
    if (!binDir) throw new Error("The toolchain check failed");
    return { durationMs: Math.round(performance.now() - startedAt), deferred };
  }

  try {
    // Settle a verified snapshot before timing any run. The timed pairs all
    // start from this snapshot and differ only in the weekly timestamp.
    await ensurePinnedToolchains({ dataDir, artifacts, fetchImpl, fullVerification: true });
    const fresh = JSON.parse(await readFile(stampPath, "utf8")) as { fullCheckAt: number };
    const { current, due } = await measureToolchainCheckPairs({
      runs,
      now: Date.now,
      setFullCheckAt: (fullCheckAt) =>
        writeStamps(stampPath, JSON.stringify({ ...fresh, fullCheckAt })),
      timeCheck: timeLaunchCheck,
    });
    const median = (values: number[]) =>
      [...values].sort((left, right) => left - right)[Math.floor(values.length / 2)]!;
    console.log(
      JSON.stringify(
        {
          platforms,
          stampsCurrentMs: current,
          fullCheckDueMs: due,
          medians: { stampsCurrent: median(current), fullCheckDue: median(due) },
        },
        null,
        2,
      ),
    );
  } finally {
    await writeStamps(stampPath, original);
  }
}

if (import.meta.main) await main();

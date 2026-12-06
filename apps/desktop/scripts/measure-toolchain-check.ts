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
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { ensurePinnedToolchains } from "@orkestrator/toolchain/manager";
import { pinnedArtifactsForPlatforms } from "@orkestrator/toolchain/manifest";
import { preparePinnedToolchains } from "../electron/toolchain-startup.js";

function argumentValue(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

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
const { dataDir, status: state } = JSON.parse(status.stdout) as {
  dataDir?: string;
  status?: string;
};
if (!dataDir) throw new Error("The profile has no data directory; start it once first");
if (state === "ready" || state === "starting") throw new Error("Stop the profile first");
const stampPath = path.join(dataDir, "toolchains", ".verified-stamps.json");
const artifacts = pinnedArtifactsForPlatforms(platforms);

async function ageStamps(): Promise<void> {
  const stamps = JSON.parse(await readFile(stampPath, "utf8")) as { fullCheckAt: number };
  stamps.fullCheckAt = Date.now() - 8 * 24 * 60 * 60 * 1_000;
  await writeFile(stampPath, JSON.stringify(stamps));
}

async function timeLaunchCheck(): Promise<number> {
  const startedAt = performance.now();
  const binDir = await preparePinnedToolchains({
    dataDir: dataDir!,
    ensure: ensurePinnedToolchains,
    fetchImpl: (input, init) => fetch(input, init),
    onProgress: () => undefined,
    showMessageBox: async () => ({ response: 1 }),
    quit: () => undefined,
    logError: (error) => console.error(error instanceof Error ? error.message : error),
    artifacts,
    interactive: false,
  });
  if (!binDir) throw new Error("The toolchain check failed");
  return Math.round(performance.now() - startedAt);
}

const current: number[] = [];
const due: number[] = [];
// Settle the stamps first, so every timed "current" run starts from the same state.
await timeLaunchCheck();
for (let run = 1; run <= runs; run += 1) {
  current.push(await timeLaunchCheck());
  await ageStamps();
  due.push(await timeLaunchCheck());
}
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

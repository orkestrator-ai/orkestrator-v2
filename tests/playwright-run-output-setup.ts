import type { FullConfig } from "@playwright/test";
import { rmSync } from "node:fs";
import path from "node:path";
import {
  LAST_RUN_FILE_ENV,
  RUN_OUTPUT_ENV,
  SHARED_LAST_RUN_FILE,
  displayPath,
  inheritedRunOutputDir,
  keepRunFolderFresh,
  privateLastRunFile,
  pruneBrowserRuns,
  publishLastRun,
  runLeftEvidence,
} from "./playwright-run-output";

/**
 * A global setup for the browser configs whose person runs have folders of
 * their own (`tests/playwright-run-output.ts`). It runs once, in Playwright's
 * runner. When the run writes to the folder the config chose (not to an
 * explicit `--output`, and not in review validation), it says where that
 * folder is, prunes old run folders, keeps its own from being pruned while it
 * runs, and at the end says again where the files are when there are any.
 * Passing tests leave screenshots too, so that line does not speak of failures.
 */
export default function browserRunOutputSetup(config: FullConfig): (() => void) | undefined {
  const outputDir = config.projects[0]?.outputDir;
  const value = process.env[RUN_OUTPUT_ENV] ?? "";
  const separator = value.indexOf(":");
  if (!outputDir || separator < 0) return undefined;
  const runsRoot = path.dirname(value.slice(separator + 1));
  const directory = inheritedRunOutputDir(runsRoot);
  if (!directory || path.resolve(outputDir) !== directory) return undefined;

  const stopRefreshing = keepRunFolderFresh(directory);
  pruneBrowserRuns(runsRoot, directory);

  const lastRunFile = privateLastRunFile(directory);
  if (process.env[LAST_RUN_FILE_ENV] === lastRunFile) {
    // `--last-failed` has read its copy by now. Without it, the file exists at
    // exit only when this run wrote it. Playwright writes it after the global
    // teardown, so publishing waits for the runner's exit.
    rmSync(lastRunFile, { force: true });
    process.once("exit", () =>
      publishLastRun(lastRunFile, path.join(runsRoot, SHARED_LAST_RUN_FILE)),
    );
  }

  console.log(`[playwright] this run's traces and screenshots: ${displayPath(directory)}`);
  return () => {
    stopRefreshing();
    if (runLeftEvidence(directory)) {
      console.log(`[playwright] this run left traces or screenshots in ${displayPath(directory)}`);
    }
  };
}

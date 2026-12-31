import type { FullConfig } from "@playwright/test";
import path from "node:path";
import {
  RUN_OUTPUT_ENV,
  displayPath,
  inheritedRunOutputDir,
  pruneBrowserRuns,
  runLeftEvidence,
} from "./playwright-run-output";

/**
 * A global setup for the browser configs whose person runs have folders of
 * their own (`tests/playwright-run-output.ts`). It runs once, in Playwright's
 * runner. When the run writes to the folder the config chose (not to an
 * explicit `--output`, and not in review validation), it says where that
 * folder is, prunes old run folders, and at the end says again where the
 * failed tests' traces and screenshots are.
 */
export default function browserRunOutputSetup(config: FullConfig): (() => void) | undefined {
  const outputDir = config.projects[0]?.outputDir;
  const value = process.env[RUN_OUTPUT_ENV] ?? "";
  const separator = value.indexOf(":");
  if (!outputDir || separator < 0) return undefined;
  const runsRoot = path.dirname(value.slice(separator + 1));
  const directory = inheritedRunOutputDir(runsRoot);
  if (!directory || path.resolve(outputDir) !== directory) return undefined;

  pruneBrowserRuns(runsRoot, directory);
  console.log(`[playwright] this run's traces and screenshots: ${displayPath(directory)}`);
  return () => {
    if (runLeftEvidence(directory)) {
      console.log(
        `[playwright] traces and screenshots of the failed tests are in ${displayPath(directory)}`,
      );
    }
  };
}

import { defineConfig } from "@playwright/test";
import path from "node:path";
import { enterPrivateTestTmpdir } from "../../tests/private-tmpdir";

process.once("exit", enterPrivateTestTmpdir());

/**
 * The interaction timing harness (`mise run timing:interactions`,
 * docs/development/interaction-timing.md). Separate from the browser config
 * so it runs only on a profile set up for it, and only on demand: Claude
 * only, no credentials, a loopback fake model.
 */
const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "qa-interaction-timing";
const runId = process.env.ORKESTRATOR_AGENT_TEST_RUN_ID ?? profile;
const outputRoot = path.join(
  repositoryRoot,
  "output",
  "agent-testing",
  runId,
  "interaction-timing",
);

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: ["interaction-timing.spec.ts", "interaction-timing-probe.spec.ts"],
  fullyParallel: false,
  workers: 1,
  timeout: 3_000_000,
  expect: { timeout: 30_000 },
  reporter: [
    [
      path.join(import.meta.dirname, "interaction-timing-reporter.ts"),
      { outputFile: path.join(outputRoot, "results.json") },
    ],
    [
      path.join(import.meta.dirname, "artifact-sanitizing-reporter.ts"),
      { suite: "interaction-timing" },
    ],
  ],
  outputDir: path.join(outputRoot, "artifacts"),
  globalSetup: path.join(import.meta.dirname, "bridge-builds-setup.ts"),
  use: {
    browserName: "chromium",
    viewport: { width: 1440, height: 900 },
    // A trace or video would slow the page it measures, and could capture content.
    trace: "off",
    video: "off",
    screenshot: "off",
  },
});

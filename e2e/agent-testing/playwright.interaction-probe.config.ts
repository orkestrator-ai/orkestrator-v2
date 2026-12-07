import { defineConfig } from "@playwright/test";
import { enterPrivateTestTmpdir } from "../../tests/private-tmpdir";

process.once("exit", enterPrivateTestTmpdir());

// Synthetic pages and a loopback reporter fixture need only Chromium.
export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: "interaction-timing-probe.spec.ts",
  workers: 1,
  outputDir: "../../output/playwright/interaction-probe",
  use: { browserName: "chromium" },
});

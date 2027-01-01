import { defineConfig } from "@playwright/test";
import path from "node:path";
import { reviewValidationRunOptions } from "../../tests/playwright-review-validation";
import { browserRunOutputDir } from "../../tests/playwright-run-output";
import { installPlaywrightRunnerSigterm } from "../../tests/playwright-runner-sigterm";
import { enterPrivateTestTmpdir } from "../../tests/private-tmpdir";
import { publicSiteDistDirectory } from "./public-site-dist";

// Workers inherit a private TMPDIR, so the browser profiles of a worker that is
// killed land where a later run can remove them (#1425). Workers load this file
// too and reuse the runner's directory.
process.once("exit", enterPrivateTestTmpdir());
// A SIGTERM to the runner stops its `webServer` too, which Playwright starts
// in a process group of its own (to-do 8040, retired). A no-op in workers.
installPlaywrightRunnerSigterm();

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const port = Number.parseInt(process.env.ORKESTRATOR_PUBLIC_E2E_PORT ?? "4423", 10);
const baseURL = `http://127.0.0.1:${port}`;

// A folder of this run's own, outside apps/web-public/dist (public-site-dist.ts
// says why).
const distDirectory = publicSiteDistDirectory();

// Serve the built public entrypoint, including its real lazy-loaded chunks and
// SPA fallback, with vercel.json's header rules and rewrites applied
// (vercel-static-server.ts) so the browser enforces the policies a deployment
// sends; `vite preview` sends none. The pre-connection flow does not require a
// backend or credentials.
const server = path.join(import.meta.dirname, "vercel-static-server.ts");
const vercelConfig = path.join(repositoryRoot, "apps/web-public/vercel.json");
export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: "*.spec.ts",
  fullyParallel: true,
  workers: 2,
  // A hang watchdog, as in the component suite (e2e/playwright.config.ts).
  timeout: 120_000,
  forbidOnly: Boolean(process.env.CI),
  // Review validation streams one line per test and stops the run before its
  // deadline (tests/playwright-review-validation.ts).
  ...reviewValidationRunOptions("line"),
  // Each run writes to a folder of its own (tests/playwright-run-output.ts),
  // which the global setup names; in review validation it is inside the second
  // folder here.
  globalSetup: "../../tests/playwright-run-output-setup.ts",
  outputDir: browserRunOutputDir(
    path.join(repositoryRoot, "output/playwright/runs/public-site"),
    path.join(repositoryRoot, "output/playwright/public-site"),
  ),
  webServer: {
    command: `bun check && bunx vite build --bypass-lock --outDir "${distDirectory}" --emptyOutDir && bun "${server}" --dist "${distDirectory}" --config "${vercelConfig}" --port ${port}`,
    cwd: path.join(repositoryRoot, "apps/web-public"),
    url: baseURL,
    reuseExistingServer: false,
    timeout: 120_000,
  },
  use: { baseURL, browserName: "chromium", trace: "retain-on-failure" },
  projects: [
    { name: "public-mobile", use: { viewport: { width: 390, height: 844 }, hasTouch: true } },
    { name: "public-desktop", use: { viewport: { width: 1280, height: 900 } } },
  ],
});

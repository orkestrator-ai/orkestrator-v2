import { defineConfig } from "@playwright/test";
import path from "node:path";
import { installSocketTypeOfServiceGuard } from "../../apps/desktop/electron/socket-tos-guard";
import { enterPrivateTestTmpdir } from "../../tests/private-tmpdir";

// Workers inherit a private TMPDIR, so the browser profiles of a worker that is
// killed land where a later run can remove them (#1425, #1463). Workers load this
// file too and reuse the runner's directory.
process.once("exit", enterPrivateTestTmpdir());

// The specs poll servers they are still starting (Vite, fixtures) with `fetch`.
// Bundled undici 7.29.1 (Node 24.21.0) and 7.30.1 (Node 24.22.1) can throw
// EINVAL from a socket handler when a macOS peer resets the connection.
// Reuse Electron main's guard so the poll rejects normally and retries.
installSocketTypeOfServiceGuard();

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const runId = process.env.ORKESTRATOR_AGENT_TEST_RUN_ID ?? "electron-smoke";
const outputRoot = path.join(repositoryRoot, "output", "agent-testing", runId, "electron");

export default defineConfig({
  testDir: import.meta.dirname,
  // These specs launch their own Electron and need a real window, so
  // `dev:test --headless` does not apply; on Linux use a disposable display.
  globalSetup: path.join(import.meta.dirname, "electron-display-setup.ts"),
  testMatch: [
    "renderer-permissions-electron.spec.ts",
    "attention-badge-electron.spec.ts",
    "keep-awake-electron.spec.ts",
    "application-menu-electron.spec.ts",
    "electron-main.spec.ts",
    "machine-names-electron.spec.ts",
    "electron-cleanup.spec.ts",
    "headless-stop-electron.spec.ts",
    "quit-signals-electron.spec.ts",
    "web-annotations-electron.spec.ts",
    "terminal-input-resume-electron.spec.ts",
    "socket-tos-guard-electron.spec.ts",
    "service-preview-electron.spec.ts",
    "service-preview-seeded-electron.spec.ts",
    "artifact-host-electron.spec.ts",
    "design-canvas-electron.spec.ts",
    "relayed-events-electron.spec.ts",
    "connection-outage-electron.spec.ts",
    "github-sign-in-electron.spec.ts",
    "local-gateway-transport-electron.spec.ts",
    "local-gateway-transport-cpu-electron.spec.ts",
    "renderer-log-boundary-electron.spec.ts",
    "pull-request-pane-electron.spec.ts",
    "window-visibility-polls-electron.spec.ts",
    "hidden-dialogs-electron.spec.ts",
    "startup-recovery-electron.spec.ts",
    "startup-handoff-electron.spec.ts",
  ],
  workers: 1,
  timeout: 120_000,
  // Web-first assertions wait for a real DOM condition, so their budget is a
  // hang watchdog, not a speed check: Playwright's 5 s default failed healthy
  // specs on a loaded host (docs/development/testing-guide.md, "Controlled time").
  // A spec that measures latency asserts it explicitly.
  expect: { timeout: 30_000 },
  reporter: [["line"], ["json", { outputFile: path.join(outputRoot, "results.json") }]],
  outputDir: path.join(outputRoot, "artifacts"),
  use: { trace: "retain-on-failure", screenshot: "only-on-failure" },
});

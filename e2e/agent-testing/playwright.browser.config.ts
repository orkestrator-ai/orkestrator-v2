import { defineConfig } from "@playwright/test";
import path from "node:path";
import { enterPrivateTestTmpdir } from "../../tests/private-tmpdir";

// Workers inherit a private TMPDIR, so the browser profiles of a worker that is
// killed land where a later run can remove them (#1425, #1463). Workers load this
// file too and reuse the runner's directory.
//
// The profile under test was started outside this run and keeps the shared
// one; a spec that restarts it passes `outlivingProcessEnv()`. The Claude warm
// and paused-interactions configs import this one and so share it.
process.once("exit", enterPrivateTestTmpdir());

const repositoryRoot = path.resolve(import.meta.dirname, "../..");
const profile = process.env.ORKESTRATOR_AGENT_TEST_PROFILE ?? "codex-qa";
const runId = process.env.ORKESTRATOR_AGENT_TEST_RUN_ID ?? profile;
const outputRoot = path.join(repositoryRoot, "output", "agent-testing", runId, "browser");

// The one-shot runner splits the suite between profiles: the part that runs
// "everything else" leaves out the specs its other parts name
// (`BROWSER_SUITE_PARTS` in `apps/desktop/scripts/dev/isolated-browser.ts`).
const elsewhere = (process.env.ORKESTRATOR_AGENT_TEST_SPECS_ELSEWHERE ?? "")
  .split(",")
  .filter(Boolean);

export default defineConfig({
  testDir: import.meta.dirname,
  testIgnore: elsewhere,
  testMatch: [
    "browser-gateway.spec.ts",
    "lazy-startup-dialogs.spec.ts",
    "create-environment-handoff-pairing.spec.ts",
    "steer-inactive-live.spec.ts",
    "steer-missed-live.spec.ts",
    "pipeline-delete.spec.ts",
    "environment-delete-retry.spec.ts",
    "headless-profile.spec.ts",
    "renderer-error-ring-browser.spec.ts",
    "pull-request-pane.spec.ts",
    "backend-owned-state.spec.ts",
    "file-save-conflicts.spec.ts",
    "mobile-drawer-home.spec.ts",
    "external-folder-drop.spec.ts",
    "agent-accounts.spec.ts",
    "permission-rules.spec.ts",
    "design-canvas.spec.ts",
    "graph-designer.spec.ts",
    "graph-designer-editing.spec.ts",
    "graph-run-view.spec.ts",
    "graph-designer-mock.spec.ts",
    "design-container-export.spec.ts",
    "design-live.spec.ts",
    "design-resume-clients-live.spec.ts",
    "native-draft-attachments.spec.ts",
    "web-annotations-gateway.spec.ts",
    "web-annotations-approval-live.spec.ts",
    "cli-ui.spec.ts",
    "container-settings.spec.ts",
    "grok-container-login.spec.ts",
    "container-rebuild-cycle.spec.ts",
    "container-files-wiring.spec.ts",
    "container-app-wiring.spec.ts",
    "change-to-visible-latency.spec.ts",
    "changes-remote-freshness.spec.ts",
    "container-bridge-logs.spec.ts",
    "container-root-terminal.spec.ts",
    "container-terminal-close.spec.ts",
    "container-approval-stop.spec.ts",
    "container-claude-terminal-signal.spec.ts",
    "container-claude-signed-out.spec.ts",
    "container-multi-review-read-only.spec.ts",
    "container-multi-review-codex-read-only.spec.ts",
    "container-fake-engines.spec.ts",
    "container-real-engines-live.spec.ts",
    "terminal-input-resume.spec.ts",
    "terminal-mobile-panes.spec.ts",
    "terminal-size-ownership.spec.ts",
    "sidebar-width-consumers.spec.ts",
    "opencode-live.spec.ts",
    "close-retention-live.spec.ts",
    "multi-client-restarts-live.spec.ts",
    "remote-bandwidth-live.spec.ts",
    "terminal-echo-latency-live.spec.ts",
    "restore-apply-bulk-live.spec.ts",
    "transcript-parts-live.spec.ts",
    "graph-profiles-fake.spec.ts",
    "codex-typed-prompts-live.spec.ts",
    "codex-refused-login-live.spec.ts",
    "failed-turn-bell-live.spec.ts",
    "failed-turn-bell-tmux-live.spec.ts",
    "schedules-two-backends-live.spec.ts",
    "automations-live.spec.ts",
    "codex-saved-rules-live.spec.ts",
    "bug-report-live.spec.ts",
    "slash-command-inactive.spec.ts",
    "slash-command-picker.spec.ts",
    "mcp-apply-inactive.spec.ts",
    "mcp-apply-inactive-codex.spec.ts",
    "multi-review-live.spec.ts",
    "transcript-paging-live.spec.ts",
    "cold-restart-live.spec.ts",
    "dispatch-hold-live.spec.ts",
    "claude-revision-tokens-live.spec.ts",
    "agent-tab-requests-live.spec.ts",
    "environment-open-requests-live.spec.ts",
    "slow-link-live.spec.ts",
    "conditional-reads-live.spec.ts",
    "transcript-read-bytes-live.spec.ts",
    "mcp-apply-live.spec.ts",
    "capability-cursor-live.spec.ts",
    "claude-warm-runtime-live.spec.ts",
    "mcp-overlay-recovery.spec.ts",
    "mcp-overlay-terminal.spec.ts",
    "mcp-ui-matrix.spec.ts",
    "rich-transcripts-live.spec.ts",
    "idle-observation-live.spec.ts",
    "session-history-live.spec.ts",
    "client-outage.spec.ts",
    "bearer-terminal-stream-live.spec.ts",
    "background-tab-reconnect-live.spec.ts",
  ],
  fullyParallel: false,
  workers: 1,
  timeout: 120_000,
  // Web-first assertions wait for a real DOM condition, so their budget is a
  // hang watchdog, not a speed check: Playwright's 5 s default failed healthy
  // specs on a loaded host (docs/development/testing-guide.md, "Controlled time").
  // A spec that measures latency asserts it explicitly.
  expect: { timeout: 30_000 },
  reporter: [
    ["line"],
    ["json", { outputFile: path.join(outputRoot, "results.json") }],
    [path.join(import.meta.dirname, "artifact-sanitizing-reporter.ts"), { suite: "browser" }],
  ],
  outputDir: path.join(outputRoot, "artifacts"),
  globalSetup: path.join(import.meta.dirname, "bridge-builds-setup.ts"),
  globalTeardown: path.join(import.meta.dirname, "global-teardown.ts"),
  use: {
    // `webkit` runs a spec in Safari's engine (the iOS wrapper's WKWebView).
    browserName: process.env.ORKESTRATOR_AGENT_TEST_BROWSER === "webkit" ? "webkit" : "chromium",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
});

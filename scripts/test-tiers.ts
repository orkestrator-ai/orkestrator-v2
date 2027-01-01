/**
 * Test tiers: which test files the default suite runs.
 *
 * The default tier (`mise run test`) is meant to be deterministic and fast. A
 * test file belongs to the slow tier instead when it waits on something
 * outside the test process — real Git, tmux, Chromium, agent CLIs, servers,
 * sockets, or wall-clock sleeps and long timeouts — and so its duration and
 * outcome depend on how busy the host is. Slow-tier tests run only on demand
 * (`mise run test:slow`) and in CI (`mise run test:full`).
 *
 * The list started from measured per-file durations: every non-UI test file
 * with a median of 3 s or more across recent aggregate runs, plus UI files whose
 * whole purpose is a long or real-time fixture. Prefer making a slow test
 * deterministic (fake clocks, in-process fakes) over adding it here.
 *
 * Contention classes: whether a test file may run on a busy host.
 *
 * Independently of the tier, every test file is either contention-tolerant or
 * contention-sensitive. A tolerant file has no wall-clock budget that a busy
 * host could make it miss: on a congested machine it only finishes later. A
 * sensitive file can time out or miss a real deadline when it shares the CPU,
 * so it must wait until the host has room. Every slow-tier file is sensitive
 * by definition, and {@link CONTENTION_SENSITIVE_TESTS} names the default-tier
 * files that are too. Everything else is tolerant.
 *
 * The aggregate runner (`test-all.ts`) runs the two classes as separate
 * groups: tolerant groups start at once, even when another worktree's suite is
 * running, and sensitive groups queue for free host capacity and for the
 * host-wide complete-run lock (`test-admission.ts`).
 */
import { readdirSync, statSync, type Dirent } from "node:fs";
import path from "node:path";

export const TEST_TIER_ENV = "ORKESTRATOR_TEST_TIER";
export const TEST_TIERS = ["default", "slow", "all"] as const;
export type TestTier = (typeof TEST_TIERS)[number];

/**
 * Patterns that are slow by construction, wherever they live in a package
 * that lists them. The root group's slow-tier scan walks the whole
 * repository for them and keeps only files under its discovery roots.
 */
const LIVE_PATTERNS = ["**/*-live.test.ts", "**/*.live.test.ts", "**/*.integration.test.ts"];

/**
 * Slow-tier globs per package, relative to the package directory (`.` is the
 * repository root's own test group).
 */
export const SLOW_TESTS: Readonly<Record<string, readonly string[]>> = {
  ".": [
    // Unit tests of the `scripts/*-live.ts` benchmarks are named
    // `*-live-script.test.ts`, so these patterns leave them in the default tier.
    ...LIVE_PATTERNS,
    // Real Git repositories for the advisory backend-ownership diff scan.
    "tests/unit/backend-ownership-git.test.ts",
    "tests/unit/design-qualification-processes.test.ts",
    "tests/unit/electron-spec-process-ownership.test.ts",
    "tests/unit/firewall-default-boot.test.ts",
    // Boots and live edits of the real init-firewall.sh and update-firewall.sh
    // against stub tools; the name-list checks are in firewall-egress-filter-names.
    "tests/unit/firewall-egress-filter.test.ts",
    "tests/unit/firewall-policy.test.ts",
    "tests/unit/firewall-refresh.test.ts",
    // Real Git repositories built per run.
    "tests/unit/flaky-tests-tooling-git.test.ts",
    "tests/unit/git-branch-helpers.test.ts",
    // Runs the real install.sh in bash about 18 times with stub tools.
    "tests/unit/install-script.test.ts",
    // Real `bun pm pack` and `bun install` against a loopback registry, then install.sh.
    "tests/unit/install-script-locked-run.test.ts",
    "tests/unit/migrate-copy.test.ts",
    // Streams a 50 MB archive with a Git repository through the real copy helper.
    "tests/unit/migrate-copy-drain-window.test.ts",
    "tests/unit/pi-bridge-vendor.test.ts",
    "tests/unit/playwright-spec-loading.test.ts",
    "tests/unit/release/release-desktop.test.ts",
    // Runs the real Linux-builder script in bash against a local Git origin.
    "tests/unit/release/release-linux-remote-script.test.ts",
    "tests/unit/run-logged.test.ts",
    "tests/unit/runtime-env-wiring.test.ts",
    "tests/unit/test-all.test.ts",
    "tests/unit/test-diagnostic-bounds.test.ts",
    // Races the slow-tier scan against a real process rebuilding dist/ (flake 9909).
    "tests/unit/test-tiers-scan-race.test.ts",
    // Real busy-loop processes pinned to a core, and a signalled runner.
    "tests/unit/test-under-contention-processes.test.ts",
    // Real Git repositories, and clones over file://, in every test.
    "tests/unit/workspace-setup-git-mirror.test.ts",
    // The setup script's real functions in bash against real Git repositories;
    // its text-only checks are in workspace-setup-script-contract.
    "tests/unit/workspace-setup-preserve.test.ts",
  ],
  "apps/backend": [
    ...LIVE_PATTERNS,
    // Real Chromium sandboxes and preview workers.
    "src/core/transcript-artifacts/**/*.test.ts",
    // Real tmux sessions polled on wall-clock ticks.
    "tests/tmux*.test.ts",
    "src/core/tmux/*.test.ts",
    "src/core/agent-accounts/containers.test.ts",
    "src/core/agent-accounts/accounts.test.ts",
    "src/core/agent-mail-service.test.ts",
    // Real Git against a local origin, like its sibling below.
    "src/core/agents-md-merge.test.ts",
    "src/core/agents-md-pr.test.ts",
    "src/core/change-tracking/acceptance-sharing.test.ts",
    "src/core/change-tracking/review-regressions.test.ts",
    "src/core/commands/environment-worktree-location.test.ts",
    "src/core/commands/files-remote-fetch.test.ts",
    "src/core/commands/project-creation.test.ts",
    "src/core/commands/registry-project-home.test.ts",
    // Real fake-bridge processes and Git, like its coordinator siblings.
    "src/core/commands/servers-agent-test-origin.test.ts",
    "src/core/commands/servers-coordinator-opencode.test.ts",
    "src/core/commands/servers-coordinator.test.ts",
    // Isolated Bun command sweep with per-call and process deadlines.
    "src/core/commands/secret-sweep.test.ts",
    "src/core/commands/state-sync.test.ts",
    "src/core/commands/terminal-terminate.test.ts",
    "src/core/containers/git-fetch-git.test.ts",
    "src/core/containers/worktree-signal-install.test.ts",
    "src/core/coordinator/fork-worker.test.ts",
    "src/core/coordinator/service.test.ts",
    "src/core/coordinator/status-wakes.test.ts",
    "src/core/coordinator/surface-actions.test.ts",
    "src/core/design/renderer.test.ts",
    "src/core/diff-stats-tracking.test.ts",
    "src/core/environments/cleanup-reconciler.test.ts",
    "src/core/environments/cleanup.test.ts",
    "src/core/environments/move.test.ts",
    "src/core/environments/move.*.test.ts",
    "src/core/index.test.ts",
    "src/core/native-agent/service-progressive.test.ts",
    "src/core/nodes/node-project-copy.test.ts",
    // Real stand-in `opencode2` servers, polled for readiness.
    "src/core/opencode2/host-server.test.ts",
    "src/core/previews/local-discovery.test.ts",
    "src/core/public-api/public-api-exec.test.ts",
    "src/core/public-api/public-api-exec-processes.test.ts",
    "src/core/public-api/public-api-project-init-cascade.test.ts",
    "src/core/public-api/public-api-project-removal-safety.test.ts",
    "src/core/public-api/public-api-projects.test.ts",
    "src/core/public-api/public-api-schedules.test.ts",
    "src/core/review/service-part-*.test.ts",
    "src/core/review/validation-worker.*.test.ts",
    "src/core/root-changes.test.ts",
    "src/core/shell.test.ts",
    // Credential runs against real shells, deadlines and process-group cancellation.
    "src/core/credentials/service-runs.test.ts",
    "src/core/terminals/history-part-*.test.ts",
    "src/core/worktrees/snapshots-git.test.ts",
    // Every case spawns real CLI processes that cold-boot the gateway.
    "src/gateway-result-channels.test.ts",
    "src/preview-publication.test.ts",
    "src/remote-bandwidth-baseline.test.ts",
    "tests/gateway-proxy-idle-timers.test.ts",
    // Command-line checks of the mail-store size benchmark: ten cold `bun`
    // subprocesses, one of them a real sized run.
    "tests/agent-mail-store-size-bench.test.ts",
    // Twenty concurrent `sh` hook writers, and one held off by a real flock holder.
    "tests/claude-state-signal-hook-writers.test.ts",
    "tests/commands-environment-fork.test.ts",
    "tests/commands-integration.test.ts",
    "tests/commands-io-coverage.test.ts",
    "tests/commands-local-bridge-reuse.test.ts",
    "tests/commands-registry-docker.test.ts",
    "tests/commands-registry-environments-create.test.ts",
    "tests/commands-registry-environments-status.test.ts",
    "tests/commands-registry-environments.test.ts",
    "tests/commands-registry-pr.test.ts",
    "tests/commands-registry-servers.test.ts",
    "tests/commands-registry-terminal.test.ts",
    "tests/container-log-service.test.ts",
    // Real `sh` boot-probe polling loops, timed on the wall clock.
    "tests/container-readiness-boot-wait.test.ts",
    "tests/container-network.test.ts",
    "tests/container-replacement.test.ts",
    "tests/egress-gateway.test.ts",
    "tests/multi-review-claude-bridge-restart.test.ts",
    // Runs the real entrypoint.sh setup section in bash about 60 times.
    "tests/portable-inputs-stamps.test.ts",
    "tests/recurring-baseline.test.ts",
    // The terminal-latency harness: a real PTY and client and producer
    // processes, asserting a wall-clock budget.
    "tests/terminal-latency-smoke.test.ts",
    "tests/standalone.test.ts",
    "tests/standalone.*.test.ts",
    "tests/worktree-watcher-real.test.ts",
    "tests/worktree-watcher.test.ts",
  ],
  "apps/desktop": [
    ...LIVE_PATTERNS,
    "scripts/dev/isolated-browser.test.ts",
    "tests/backend-process.test.ts",
    // The real message script in a real shell, which polls and waits on the clock.
    "tests/mac-install-notice.test.ts",
    // Real children whose slow migrations outlast shortened startup limits.
    "tests/startup-deadline.test.ts",
  ],
  "apps/web": [
    "src/components/chat/rich-transcript.long-fixture.test.tsx",
    "src/hooks/useArtifactPublications.test.ts",
    "src/lib/store-resource-sync.test.ts",
    // Production builds of the renderer (network-bytes renderer build batch).
    "src/lib/renderer-build-output.integration.test.ts",
    "src/lib/vite-plugin-renderer-preload.integration.test.ts",
    "src/lib/vite-plugin-startup-chunks.integration.test.ts",
  ],
  "bridges/acp-bridge": [
    "src/acp-context.test.ts",
    "src/acp-http.test.ts",
    "src/acp-persistence.test.ts",
    // One real process tree per test, reaped on wall-clock grace periods.
    "src/acp-process-tree.test.ts",
    "src/acp-prompt.test.ts",
    "src/acp-reconciliation.test.ts",
    "src/acp-session-close.test.ts",
    "src/acp-session.test.ts",
    "src/acp-transcript.test.ts",
  ],
  "bridges/claude-bridge": [
    ...LIVE_PATTERNS,
    "src/sdk-compatibility.test.ts",
    "src/services/session-manager-core.test.ts",
  ],
  "bridges/codex-bridge": [
    ...LIVE_PATTERNS,
    "src/app-server-http.test.ts",
    "src/app-server-runtime-lifecycle.test.ts",
    "src/app-server-runtime-prompt.test.ts",
  ],
  "bridges/cursor-bridge": ["src/initial-run.test.ts", "src/login-no-open-browser.test.ts"],
  "bridges/pi-bridge": [...LIVE_PATTERNS, "src/http.test.ts"],
  "packages/cli": [
    "tests/cli-client.test.ts",
    // Boots the packaged backend and waits for it to be ready and to stop.
    "tests/cli-packaged-backend.test.ts",
    "tests/client-waits.test.ts",
    "tests/launcher.test.ts",
    // Boots the real launcher and databases, once per interruption point.
    "tests/launcher-database.test.ts",
    "tests/launcher-database-faults.test.ts",
    // The same, with migrations that outlast shortened readiness limits.
    "tests/launcher-upgrade.test.ts",
  ],
  "packages/protocol": [
    ...LIVE_PATTERNS,
    "src/node/workspace-change-probe.test.ts",
    "src/node/preview-forward.test.ts",
  ],
};

/**
 * Default-tier files that are contention-sensitive, per package as in
 * {@link SLOW_TESTS}: each has failed only on a busy host (overlapped or
 * parallel runs, `mise run test:contention`) and passed alone, because it
 * waits on something real (a socket, a subprocess, a timer) against a
 * wall-clock budget. They stay in the default tier, so `mise run test` still
 * runs them, but in a group that waits for a quiet host. A slow-tier file is
 * already sensitive and must not be listed here.
 *
 * Prefer removing the wall-clock dependency (fake clocks, in-process fakes)
 * over adding a file. Add one when a flake case shows a load-only failure,
 * and cite the case beside it.
 */
export const CONTENTION_SENSITIVE_TESTS: Readonly<Record<string, readonly string[]>> = {
  ".": [
    // Real socket reset and delivery polling showed load-only failure (9999).
    "e2e/agent-testing/remote-bandwidth-meter.test.ts",
    // Runs the real disk-report script; its child timed out under load (0259).
    "tests/unit/disk-report.test.ts",
    // Real scheduler subprocesses and timed admission waits (9891).
    "tests/unit/host-test-scheduler.test.ts",
    "tests/unit/host-test-scheduler-contention.test.ts",
    // The pressure-gate admission tests moved out of host-test-scheduler.test.ts.
    "tests/unit/test-admission-pressure-gate.test.ts",
    // Real child processes reaped at a deadline (6063).
    "tests/unit/activity-sweep-bridge.test.ts",
  ],
  "apps/backend": [
    // Real Git, subprocess, socket or timer waits against deadlines; each
    // failed only in loaded aggregate runs (flake cases cited).
    "src/core/build-pipeline/scheduling.test.ts", // 0205
    // A cold child must commit its dispatch before the parent can SIGKILL it (10254).
    "src/core/build-pipeline/service-recovery.test.ts",
    "tests/commands-registry-coverage.test.ts", // 0633
    "src/core/git/fsmonitor.test.ts", // 1253
    "src/core/commands/review.test.ts", // 0711
    "tests/codex-subagent-cards.test.ts", // 0310
    "tests/commands-container-exec.test.ts", // 0154
    "tests/container-readiness.test.ts", // 0230
    "tests/portable-inputs-user-extensions.test.ts", // 6082
    "tests/portable-inputs-shared-skills.test.ts", // 6082
    "src/core/previews/listener-ownership.test.ts", // 4843
    "tests/shell.test.ts", // 4471, 7341
    "tests/parent-bound-command.test.ts", // 4471
    "src/core/diff-baseline.test.ts", // 6063
    "src/core/commands/files-delete-folder.test.ts", // 9839
    "src/core/review/worktree-fingerprint.test.ts", // 1491
    "src/core/coordinator/worker-turns.test.ts", // 6600
    "src/core/commands/environment-cleanup.test.ts", // 9879
    "tests/gateway-proxy.test.ts", // 9998
    "src/core/agent-tools-peer-gate.test.ts", // 9959
    "tests/gateway-sse-gzip-routes.test.ts", // 9931
    "tests/standalone-ready.test.ts", // 0491, 4045
    "src/core/storage/backups.test.ts", // 1317
    "src/core/containers/host-reachability.test.ts", // 6601
    "src/core/session-title-runners.test.ts", // 1460
    "src/core/fix-path.test.ts", // 0671
    "tests/claude-credential-injection.test.ts", // 0163, 0748
    "tests/commands-files.test.ts", // 9852
    "src/core/command-failed-error-print.test.ts", // 4044
    "src/preview-relay-supervisor.test.ts", // 6150
    "src/core/design/cross-process.test.ts", // 0978
  ],
  "apps/desktop": [
    "tests/preview-external-forward.test.ts", // 10081
    "scripts/dev/coordinator-live-runner.test.ts", // 9870
    "scripts/dev/fixture.test.ts", // 9912
  ],
  "bridges/acp-bridge": ["src/acp-generalization.test.ts"], // 0219
  "bridges/claude-bridge": ["src/services/runtime-env.test.ts"], // 0197
  "bridges/codex-bridge": [
    "src/runtime-env.test.ts", // 0093
    "src/testing/fake-codex-app-server.test.ts", // 0210
  ],
  "bridges/cursor-bridge": [
    "src/http.test.ts", // 0185
    "src/config.test.ts", // 0158
  ],
  "bridges/pi-bridge": ["src/prompt-cancel-preflight.test.ts"], // 1002
  "packages/cli": [
    "tests/fix-command.test.ts", // 0746, 1008
    "tests/command-surface.test.ts", // 0955, 9944
  ],
  "packages/protocol": ["src/node/preview-websocket.test.ts"], // 10123
  "packages/toolchain": ["src/manager.test.ts"], // 0149
};

/** Selects one contention class in package scripts (`bun-test-tier.ts`). */
export const TEST_CONTENTION_ENV = "ORKESTRATOR_TEST_CONTENTION";
export const TEST_CONTENTIONS = ["tolerant", "sensitive"] as const;
export type TestContention = (typeof TEST_CONTENTIONS)[number];

/** The contention class `env` selects, or `undefined` for both classes. */
export function testContention(env: NodeJS.ProcessEnv): TestContention | undefined {
  const value = env[TEST_CONTENTION_ENV];
  if (value === undefined || value === "") return undefined;
  if ((TEST_CONTENTIONS as readonly string[]).includes(value)) return value as TestContention;
  throw new Error(
    `${TEST_CONTENTION_ENV} must be one of ${TEST_CONTENTIONS.join(", ")}; got ${value}`,
  );
}

export function testTier(env: NodeJS.ProcessEnv): TestTier {
  const value = env[TEST_TIER_ENV];
  if (value === undefined || value === "") return "default";
  if ((TEST_TIERS as readonly string[]).includes(value)) return value as TestTier;
  throw new Error(`${TEST_TIER_ENV} must be one of ${TEST_TIERS.join(", ")}; got ${value}`);
}

/**
 * Directories the slow-tier scan never enters: dependencies and build output.
 * Neither holds test sources, and a concurrent build deletes `dist/` entries
 * while the scan is listing them (flake 9909: `Bun.Glob.scanSync` over the
 * whole package threw ENOENT on a `dist/artifact-runtime` file).
 */
const SCAN_SKIPPED_DIRECTORIES = new Set(["node_modules", "dist"]);
const GLOB_SEGMENT = /[*?[\]{}!]/;

function isVanished(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Files under `directory/base`, relative to `directory`, skipping hidden
 * entries (as `Bun.Glob` does without `dot`) and the skipped directories. An
 * entry that disappears between being listed and being read is dropped rather
 * than failing the scan.
 */
function walkFiles(directory: string, base: string): string[] {
  const files: string[] = [];
  const pending = [base];
  while (pending.length > 0) {
    const relative = pending.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(path.join(directory, relative), { withFileTypes: true });
    } catch (error) {
      if (isVanished(error)) continue;
      throw error;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const child = relative === "" ? entry.name : `${relative}/${entry.name}`;
      if (entry.isDirectory()) {
        if (!SCAN_SKIPPED_DIRECTORIES.has(entry.name)) pending.push(child);
      } else if (entry.isFile()) {
        files.push(child);
      }
    }
  }
  return files;
}

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch (error) {
    if (isVanished(error)) return false;
    throw error;
  }
}

/** Slow-tier files that exist under `directory`, relative to it, sorted. */
export function slowTestFiles(root: string, packageDirectory: string): string[] {
  return matchingTestFiles(root, packageDirectory, SLOW_TESTS[packageDirectory] ?? []);
}

/**
 * Default-tier contention-sensitive files ({@link CONTENTION_SENSITIVE_TESTS})
 * that exist under `directory`, relative to it, sorted.
 */
export function contentionSensitiveTestFiles(root: string, packageDirectory: string): string[] {
  return matchingTestFiles(
    root,
    packageDirectory,
    CONTENTION_SENSITIVE_TESTS[packageDirectory] ?? [],
  );
}

/** Files under `directory` matching any of `patterns`, relative to it, sorted. */
function matchingTestFiles(
  root: string,
  packageDirectory: string,
  patterns: readonly string[],
): string[] {
  const directory = path.join(root, packageDirectory);
  const files = new Set<string>();
  for (const pattern of patterns) {
    const segments = pattern.split("/");
    const firstGlob = segments.findIndex((segment) => GLOB_SEGMENT.test(segment));
    const candidates =
      firstGlob === -1
        ? isFile(path.join(directory, pattern))
          ? [pattern]
          : []
        : walkFiles(directory, segments.slice(0, firstGlob).join("/"));
    const glob = new Bun.Glob(pattern);
    for (const file of candidates) {
      if (file.split("/").some((segment) => SCAN_SKIPPED_DIRECTORIES.has(segment))) continue;
      if (firstGlob === -1 || glob.match(file)) files.add(file);
    }
  }
  return Array.from(files).sort();
}

/**
 * Bun arguments that select one package's tier and, optionally, one contention
 * class within it. `paths` are the package's normal discovery roots. Returns
 * `undefined` when the selection has nothing to run in this package.
 *
 * - No class: the whole tier, as before contention classes existed.
 * - `tolerant`: the default tier's files minus the contention-sensitive ones,
 *   for the default and full tiers; nothing for the slow tier, whose files are
 *   all sensitive.
 * - `sensitive`: the tier's contention-sensitive files by explicit path (the
 *   default tier's listed files, every slow-tier file, or both for `all`).
 */
export function tierArguments(
  tier: TestTier,
  root: string,
  packageDirectory: string,
  paths: readonly string[],
  contention?: TestContention,
): string[] | undefined {
  const ignore = (patterns: readonly string[] | undefined) =>
    (patterns ?? []).map((pattern) => `--path-ignore-patterns=${pattern}`);
  if (contention === "tolerant") {
    if (tier === "slow") return undefined;
    return [
      ...paths,
      ...ignore(SLOW_TESTS[packageDirectory]),
      ...ignore(CONTENTION_SENSITIVE_TESTS[packageDirectory]),
    ];
  }
  if (contention === undefined) {
    if (tier === "all") return [...paths];
    if (tier === "default") return [...paths, ...ignore(SLOW_TESTS[packageDirectory])];
  }
  // Explicit files: discovery roots may be directories or single files; keep
  // only the selected files under them.
  const selected = new Set<string>();
  if (tier !== "default")
    for (const file of slowTestFiles(root, packageDirectory)) selected.add(file);
  if (contention === "sensitive" && tier !== "slow")
    for (const file of contentionSensitiveTestFiles(root, packageDirectory)) selected.add(file);
  const roots = paths.map((entry) => entry.replace(/^\.\//, "").replace(/\/$/, ""));
  const files = Array.from(selected)
    .sort()
    .filter((file) =>
      roots.some((entry) => entry === "." || file === entry || file.startsWith(`${entry}/`)),
    );
  return files.length > 0 ? files.map((file) => `./${file}`) : undefined;
}

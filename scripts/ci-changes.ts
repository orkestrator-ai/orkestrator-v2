/**
 * Path flags for CI's gated jobs (efficiency plan item 2007, finding V-4).
 *
 * Five of CI's job runs check one narrow thing each: the preview worker's
 * staged context and its parity on arm64, the mobile shell in two browsers, and
 * Claude's hook-only qualification on Windows. They used to run on every
 * change, documentation included. The `changes` job pipes a pull request's
 * changed paths through this script, and each narrow job runs only
 * when its flag is `true`. The `test` gate job treats a job skipped by its
 * flag as passing, so the one required check still reports on every pull
 * request.
 *
 * The backend and workspace test shards have flags too, decided the other way
 * round: such a shard runs unless every changed path is known not to reach it
 * ({@link SHARD_IGNORED_PATHS}), so a path nobody thought about runs the tests.
 *
 * Every flag is `true` for a push to `main` (`--all`) and whenever the changed
 * paths cannot be listed, so a missing pattern here costs at most one pull
 * request's signal: the next `main` run still runs every job.
 *
 * Reads NUL-delimited repository paths on stdin and prints `flag=true|false`
 * lines for `$GITHUB_OUTPUT`.
 *
 * Usage: git diff --name-only -z --no-renames HEAD^1 HEAD | bun scripts/ci-changes.ts
 *        bun scripts/ci-changes.ts --all
 */

/** Inputs every narrow job shares: toolchain, dependencies, CI itself. */
export const SHARED_PATHS = [
  ".github/workflows/ci.yml",
  ".github/actions/**",
  "scripts/ci-changes.ts",
  "scripts/run-logged.ts",
  "scripts/test-all.ts",
  "scripts/test-admission.ts",
  "scripts/test-files.ts",
  "scripts/test-progress-dots.ts",
  "scripts/test-report-dir.ts",
  "scripts/test-tiers.ts",
  "scripts/test-wait-state.ts",
  // The root group's node set (V-7), imported by the runners above.
  "scripts/root-test-sets.ts",
  "scripts/root-test-groups.ts",
  "scripts/root-node-test-files.ts",
  "tests/node-only.ts",
  "tests/temp-sweep.ts",
  "tests/test-temp-sweeps.ts",
  "tests/private-tmpdir.ts",
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "mise.toml",
  "tsconfig.json",
  "turbo.json",
  "patches/**",
] as const;

// These jobs use test:logged, whose runner imports the patched-install check.
const LOGGED_TEST_PATHS = ["tests/source-guards/patched-dependencies.ts"] as const;

export const CHANGE_FLAGS = {
  /** `worker-context` and `worker-context-parity` (two runs). */
  "worker-context": [
    "docker/artifact-preview-worker/**",
    // The staged context is the worker entry's bundle and its pinned
    // playwright-core, read from the backend's manifest.
    "apps/backend/package.json",
    "apps/backend/src/core/transcript-artifacts/**",
    "packages/protocol/**",
  ],
  /** `mobile-shell-browser` (two runs): the web app served from the e2e fixture. */
  "mobile-shell": [
    ...LOGGED_TEST_PATHS,
    "apps/web/**",
    // The shared browser fixture renders the permission-rule panel.
    "apps/backend/src/core/permission-rules/request-detail.ts",
    "e2e/**",
    "packages/**",
    "scripts/build-component-fixture.sh",
    "scripts/ci-ubuntu-apt-sources.sh",
    "scripts/stage-playwright-apt-archives.ts",
    "tests/playwright-*.ts",
  ],
  /** `claude-hook-only-windows` (one run). */
  "claude-windows": [
    ...LOGGED_TEST_PATHS,
    "bridges/claude-bridge/**",
    "packages/**",
    "tests/conformance/**",
    // The bridge's test preloads (tests/setup-node.ts and what it imports).
    "tests/*.ts",
  ],
} as const satisfies Record<string, readonly string[]>;

/**
 * Paths a test shard's suites cannot observe. `except` names the files under an
 * ignored tree that they do import, run or read; `tests/unit/ci-workflows.test.ts`
 * derives those from the sources (`ci-shard-inputs.ts`) and fails when one is
 * missing here.
 */
export const SHARD_IGNORED_PATHS = {
  /** `test-backend` (two runs): the backend package. */
  "test-backend": {
    ignore: [
      "docs/**",
      "*.md",
      "**/AGENTS.md",
      "**/CLAUDE.md",
      "apps/web/**",
      "apps/web-public/**",
      "e2e/**",
      "tests/unit/**",
    ],
    except: [
      "apps/web/src/components/settings/mcp-servers/mcp-live-join.ts",
      "apps/web/src/hooks/native-inline-transcript.ts",
      "apps/web/src/lib/backend.ts",
      "apps/web/src/lib/backend/**",
      "apps/web/src/lib/data-saving-policy.ts",
      "apps/web/src/lib/native-session-read-policy.ts",
      "apps/web/src/lib/native/terminal-websocket-client.ts",
      "apps/web/src/lib/terminal-osc52.ts",
      "docs/architecture/agent-messaging.md",
      "e2e/fixture/data-saving-gateway-server.ts",
      "e2e/fixture/sse-gzip-gateway-server.ts",
      "tests/unit/gnu-shell-tools.ts",
    ],
  },
  /**
   * `test-workspace`: every other workspace package. Its tests import most of
   * the backend, so little but documentation can skip it.
   */
  "test-workspace": {
    ignore: ["docs/**", "*.md", "**/AGENTS.md", "**/CLAUDE.md", "tests/unit/**"],
    except: [
      "AGENTS.md",
      "README.md",
      "docs/architecture/logging.md",
      "docs/development/agent-testing.md",
      "docs/development/releasing.md",
      "docs/development/source-hint-emitter.md",
    ],
  },
} as const satisfies Record<string, { ignore: readonly string[]; except: readonly string[] }>;

export type ShardFlag = keyof typeof SHARD_IGNORED_PATHS;
export type ChangeFlag = keyof typeof CHANGE_FLAGS | ShardFlag;

/** Every flag this script publishes, in output order. */
export const ALL_CHANGE_FLAGS = [
  ...Object.keys(CHANGE_FLAGS),
  ...Object.keys(SHARD_IGNORED_PATHS),
] as ChangeFlag[];

const globs = new Map<string, Bun.Glob>();
function matches(pattern: string, file: string): boolean {
  let glob = globs.get(pattern);
  if (!glob) {
    glob = new Bun.Glob(pattern);
    globs.set(pattern, glob);
  }
  return glob.match(file);
}

/** Whether a changed path may affect a test shard; unknown paths may. */
function reachesShard(flag: ShardFlag, file: string): boolean {
  const { ignore, except } = SHARD_IGNORED_PATHS[flag];
  return (
    except.some((pattern) => matches(pattern, file)) ||
    !ignore.some((pattern) => matches(pattern, file))
  );
}

/** Each gated job's flag for a list of changed repository paths. */
export function changeFlags(files: readonly string[]): Record<ChangeFlag, boolean> {
  const touches = (patterns: readonly string[]) =>
    files.some((file) => patterns.some((pattern) => matches(pattern, file)));
  const shared = touches(SHARED_PATHS);
  return Object.fromEntries([
    ...Object.entries(CHANGE_FLAGS).map(([flag, patterns]) => [flag, shared || touches(patterns)]),
    // No listed path is no evidence that a shard is unaffected.
    ...(Object.keys(SHARD_IGNORED_PATHS) as ShardFlag[]).map((flag) => [
      flag,
      shared || files.length === 0 || files.some((file) => reachesShard(flag, file)),
    ]),
  ]) as Record<ChangeFlag, boolean>;
}

export function allFlags(): Record<ChangeFlag, boolean> {
  return Object.fromEntries(ALL_CHANGE_FLAGS.map((flag) => [flag, true])) as Record<
    ChangeFlag,
    boolean
  >;
}

export function formatFlags(flags: Record<ChangeFlag, boolean>): string {
  return Object.entries(flags)
    .map(([flag, value]) => `${flag}=${value}\n`)
    .join("");
}

if (import.meta.main) {
  const all = process.argv.includes("--all");
  const files = all ? [] : (await Bun.stdin.text()).split("\0").filter(Boolean);
  const flags = all ? allFlags() : changeFlags(files);
  process.stderr.write(all ? "Every gated job runs.\n" : `${files.length} changed path(s).\n`);
  process.stdout.write(formatFlags(flags));
}

import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const root = path.resolve(import.meta.dir, "../..");
const read = (relativePath: string) => readFileSync(path.join(root, relativePath), "utf8");
type MiseTask = { run?: string | string[]; env?: Record<string, string>; raw_args?: boolean };
const miseTasks = () =>
  (Bun.TOML.parse(read("mise.toml")) as { tasks: Record<string, MiseTask> }).tasks;
const BRIDGE_MANIFESTS = [
  "bridges/acp-bridge/package.json",
  "bridges/claude-bridge/package.json",
  "bridges/codex-bridge/package.json",
  "bridges/cursor-bridge/package.json",
  "bridges/pi-bridge/package.json",
];

describe("monorepo orchestration scripts", () => {
  test("the format tasks use Bun and only the write task edits files", () => {
    const tasks = miseTasks();
    expect(tasks.format?.run).toBe("bun fmt .");
    expect(tasks["format:check"]?.run).toBe("bun fmt --check .");
  });

  test("Bun check rejects a type error and accepts the repaired project", () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), "orkestrator-typecheck-"));
    try {
      writeFileSync(
        path.join(fixture, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: { strict: true, noEmit: true, types: [] },
          files: ["index.ts"],
        }),
      );
      writeFileSync(path.join(fixture, "index.ts"), 'export const value: number = "wrong";\n');
      const check = () =>
        Bun.spawnSync([process.execPath, "check", "-p", "tsconfig.json"], {
          cwd: fixture,
          stdout: "pipe",
          stderr: "pipe",
        });
      const failed = check();
      expect(failed.exitCode).not.toBe(0);
      expect(failed.stdout.toString() + failed.stderr.toString()).toContain("TS2322");
      writeFileSync(path.join(fixture, "index.ts"), "export const value: number = 1;\n");
      expect(check().exitCode).toBe(0);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("Bun fmt check preserves input and formatting honors bunfig printWidth", () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), "orkestrator-format-"));
    try {
      writeFileSync(path.join(fixture, "bunfig.toml"), read("bunfig.toml"));
      const file = path.join(fixture, "index.ts");
      const unformatted =
        'export const value={firstProperty:"first value",secondProperty:"second value"}\n';
      // Fits the configured 100 columns, but exceeds the default 80.
      const formatted =
        'export const value = { firstProperty: "first value", secondProperty: "second value" };\n';
      writeFileSync(file, unformatted);
      const format = (...args: string[]) =>
        Bun.spawnSync([process.execPath, "fmt", ...args, "index.ts"], {
          cwd: fixture,
          stdout: "pipe",
          stderr: "pipe",
        });
      expect(format("--check").exitCode).toBe(1);
      expect(readFileSync(file, "utf8")).toBe(unformatted);
      expect(format().exitCode).toBe(0);
      expect(readFileSync(file, "utf8")).toBe(formatted);
      expect(format("--check").exitCode).toBe(0);
      // Prove this fixture detects losing the repository's formatter settings.
      writeFileSync(path.join(fixture, "bunfig.toml"), read("bunfig.toml").split("[fmt]")[0]!);
      expect(format("--check").exitCode).toBe(1);
      expect(format().exitCode).toBe(0);
      expect(readFileSync(file, "utf8")).not.toBe(formatted);
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("Bun fmt honors every bunfig ignore pattern during directory formatting", () => {
    const fixture = mkdtempSync(path.join(os.tmpdir(), "orkestrator-format-ignore-"));
    try {
      writeFileSync(path.join(fixture, "bunfig.toml"), read("bunfig.toml"));
      const ignored = [
        "bridges/codex-bridge/src/app-server/generated/protocol.ts",
        "docs/example.ts",
        "notes/example.md",
      ];
      const source = "export const value={messy:true}\n";
      const markdown = "#   Unformatted heading\n";
      for (const relativePath of [...ignored, "index.ts"]) {
        const file = path.join(fixture, relativePath);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, relativePath.endsWith(".md") ? markdown : source);
      }
      const format = (...args: string[]) =>
        Bun.spawnSync([process.execPath, "fmt", ...args, "."], {
          cwd: fixture,
          stdout: "pipe",
          stderr: "pipe",
        });
      expect(format().exitCode).toBe(0);
      expect(readFileSync(path.join(fixture, "index.ts"), "utf8")).toBe(
        "export const value = { messy: true };\n",
      );
      for (const relativePath of ignored) {
        expect(readFileSync(path.join(fixture, relativePath), "utf8")).toBe(
          relativePath.endsWith(".md") ? markdown : source,
        );
      }
      expect(format("--check").exitCode).toBe(0);
      writeFileSync(path.join(fixture, "bunfig.toml"), read("bunfig.toml").split("[fmt]")[0]!);
      expect(format("--check").exitCode).toBe(1);
      expect(format().exitCode).toBe(0);
      for (const relativePath of ignored) {
        expect(readFileSync(path.join(fixture, relativePath), "utf8")).not.toBe(
          relativePath.endsWith(".md") ? markdown : source,
        );
      }
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("backend build externalizes Sharp and vendors its complete runtime closure", () => {
    const source = read("apps/backend/scripts/build.ts");
    const runtimeWorkflow = read(".github/workflows/validate-bun-runtime.yml");
    const rootPackage = JSON.parse(read("package.json")) as {
      build?: { extraResources?: Array<{ from?: string; to?: string }> };
    };
    expect(source).toContain('entrypoints: [path.join(packageRoot, "src/main.ts")]');
    expect(source).toContain('external: ["sharp", "playwright-core"]');
    expect(source).toContain('path.join(output, "node_modules/playwright-core")');
    expect(source).toContain('["sharp", "detect-libc", "semver"]');
    expect(source).toContain('path.join(output, "node_modules/@img")');
    expect(source).toContain("if (!result.success)");
    expect(rootPackage.build?.extraResources).toContainEqual(
      expect.objectContaining({
        from: "apps/backend/dist/node_modules",
        to: "backend/node_modules",
      }),
    );
    expect(miseTasks()["verify:packaged-backend"]?.run).toBe(
      "bun scripts/verify-packaged-backend.ts",
    );
    expect(runtimeWorkflow).toContain("mise run build:all");
    expect(runtimeWorkflow).toContain("bunx electron-builder --dir");
    expect(runtimeWorkflow).toContain("bun scripts/install-packaged-app-linux.ts");
    expect(runtimeWorkflow).toContain("desktop-file-validate");
    expect(runtimeWorkflow).toContain("mise run verify:packaged-backend");
    expect(runtimeWorkflow).toContain("tests/standalone.test.ts");
  });

  test("desktop build and development scripts propagate failures and clean children", () => {
    const build = read("apps/desktop/scripts/build.ts");
    const bundle = read("apps/desktop/scripts/electron-bundle.ts");
    const dev = read("apps/desktop/scripts/dev.ts");
    const lifecycle = read("apps/desktop/scripts/dev/lifecycle.ts");
    const ownership = read("apps/desktop/scripts/dev/profile-ownership.ts");
    // The type gate is Turbo's `build` → `typecheck` edge, not a second
    // `bun check` inside the build (see the test below).
    expect(build).not.toContain('"check"');
    expect(build).toContain("dependencies.bundle ?? bundleElectron");
    expect(build).toContain("if (!result.success)");
    expect(bundle).toContain("Bun.build(");
    expect(bundle).toContain('"electron/main.ts"');
    expect(bundle).toContain('"electron/preload.ts"');
    expect(bundle).toContain('external: ["electron"]');
    expect(bundle).toContain('target: "node"');
    expect(build).toContain("rmSync(output");
    // Development must bundle like production: a `tsc` emit leaves workspace
    // imports pointing at raw `.ts` sources that Electron's Node cannot run.
    expect(lifecycle).toContain('spawnSync("bun", ["check", "-p"');
    expect(lifecycle).toContain(
      "await compileElectronForDevelopment(profile.logDir, dependencies)",
    );
    expect(dev).toContain("await startDevelopment");
    expect(dev).toContain("process.exitCode = 1");
    expect(lifecycle).toContain("killOwnedChild(electron");
    expect(lifecycle).toContain("killOwnedChild(vite");
    // Not `once`: the launcher gets each signal twice (see `onStopSignals`).
    expect(lifecycle).toContain("onStopSignals((signal) =>");
    expect(ownership).toContain('target.on("SIGINT"');
    expect(ownership).toContain('target.on("SIGTERM"');
    expect(lifecycle).toContain("Timed out waiting for");
    expect(lifecycle).toContain('electron!.once("exit"');
    expect(lifecycle).toContain("exited unexpectedly");
    expect(build).toContain('process.platform === "win32"');
  });

  test("desktop packaging and PTY dependencies match the macOS/Linux Bun-only support policy", () => {
    const rootPackage = JSON.parse(read("package.json")) as { build?: Record<string, unknown> };
    const backendPackage = JSON.parse(read("apps/backend/package.json")) as {
      dependencies?: Record<string, string>;
    };
    const pty = read("apps/backend/src/core/pty.ts");
    expect(rootPackage.build).not.toHaveProperty("win");
    expect(backendPackage.dependencies).not.toHaveProperty("node-pty");
    expect(pty).toContain("Bun.Terminal");
    expect(pty).toContain('platform !== "win32"');
  });

  test("Claude vendoring dereferences the SDK and leaves its platform packages out", () => {
    // Behaviour is pinned by bridges/claude-bridge/src/vendor.test.ts; this
    // keeps the source from walking the SDK's sibling packages again.
    const source = read("bridges/claude-bridge/scripts/vendor.ts");
    expect(source).toContain("await realpath(sdkLink)");
    expect(source).toContain("dereference: true");
    expect(source).not.toContain("readdir(path.dirname(sdkRoot))");
    expect(source).not.toContain('startsWith("claude-agent-sdk-")');
  });

  test("Docker builds the bridges in a separate stage with a frozen filtered install", () => {
    const source = read("docker/Dockerfile");
    const builder = source.search(/^FROM oven\/bun:\S+ AS bridge-build$/m);
    const runtime = source.indexOf("\nFROM oven/bun:", builder + 1);
    const install = source.indexOf(
      "RUN bun install --frozen-lockfile --filter claude-bridge --filter codex-bridge",
    );
    expect(builder).toBeGreaterThan(-1);
    expect(runtime).toBeGreaterThan(install);
    // Manifests, the lockfile and patches come before the install; sources after.
    for (const manifest of [
      "COPY package.json bun.lock ./",
      "COPY patches ./patches",
      "COPY packages/protocol/package.json packages/protocol/package.json",
      "COPY bridges/claude-bridge/package.json bridges/claude-bridge/package.json",
    ]) {
      const index = source.indexOf(manifest);
      expect(index).toBeGreaterThan(builder);
      expect(index).toBeLessThan(install);
    }
    for (const tree of [
      "COPY packages/protocol packages/protocol",
      "COPY bridges/claude-bridge bridges/claude-bridge",
      "COPY bridges/codex-bridge bridges/codex-bridge",
    ]) {
      expect(source.indexOf(tree)).toBeGreaterThan(install);
    }
    // The delivered image receives only each bridge's output, never the
    // builder workspace or its dependencies.
    for (const bridge of ["claude", "codex", "acp", "pi", "cursor"]) {
      expect(source).toContain(
        `COPY --from=bridge-build --chown=root:root /opt/bridge-build/bridges/${bridge}-bridge/dist /opt/${bridge}-bridge/dist`,
      );
    }
    // Only `dist` ships: sources, tests and fixtures stay in the builder.
    expect(source.slice(runtime)).not.toMatch(/\/opt\/bridge-build\/bridges\/[a-z]+-bridge \//);
    expect(source.slice(runtime)).not.toContain("bun install");
    expect(source.slice(runtime)).not.toContain("/opt/bridge-build/node_modules");
  });

  test("Docker orders the runtime layers so a bridge release re-pulls only the bridges", () => {
    const source = read("docker/Dockerfile");
    const runtime = source.indexOf("\nFROM oven/bun:", source.search(/ AS bridge-build$/m));
    // Each bridge's sources are copied just before its own build.
    for (const bridge of ["pi", "cursor", "acp", "claude", "codex"]) {
      const copy = source.indexOf(`COPY bridges/${bridge}-bridge bridges/${bridge}-bridge`);
      const build = source.indexOf(`RUN cd bridges/${bridge}-bridge && bun run build`);
      expect(build, bridge).toBeGreaterThan(copy);
      expect(source.slice(copy, build), bridge).not.toContain("\nRUN ");
    }
    // The vendored SDKs ship in their own layers ahead of every bundle, and
    // the rarely-changed tools (starship, mise) sit above both.
    const firstBridge = source.indexOf("COPY --from=bridge-build", runtime);
    const firstBundle = source.indexOf(
      "COPY --from=bridge-build --chown=root:root /opt/bridge-build/",
    );
    for (const bridge of ["pi", "cursor", "claude"]) {
      const deps = source.indexOf(
        `COPY --from=bridge-build --chown=root:root /opt/bridge-deps/${bridge}-bridge /opt/${bridge}-bridge/dist/node_modules`,
      );
      expect(deps, bridge).toBeGreaterThan(-1);
      expect(deps, bridge).toBeLessThan(firstBundle);
    }
    expect(source.indexOf("ARG STARSHIP_VERSION=")).toBeLessThan(firstBridge);
    expect(source.indexOf("ARG MISE_VERSION=")).toBeLessThan(firstBridge);
    expect(source.indexOf("COPY docker/", firstBridge)).toBeGreaterThan(
      source.lastIndexOf("COPY --from=bridge-build"),
    );
  });

  test("Docker clears npm's cache in every global install layer", () => {
    const instructions = read("docker/Dockerfile")
      .replace(/\\\n/g, " ")
      .split("\n")
      .filter((line) => line.includes("npm install -g"));
    expect(instructions.length).toBeGreaterThanOrEqual(3);
    for (const line of instructions) {
      expect(line, line).toContain("&& npm cache clean --force");
    }
  });

  test("CLI build cache includes every source tree bundled from outside its workspace", () => {
    const turbo = JSON.parse(read("packages/cli/turbo.json")) as {
      tasks?: Record<string, { inputs?: string[] }>;
    };
    const inputs = turbo.tasks?.build?.inputs ?? [];

    expect(inputs).toContain("$TURBO_DEFAULT$");
    for (const externalInput of [
      "$TURBO_ROOT$/tsconfig.json",
      "$TURBO_ROOT$/apps/backend/package.json",
      "$TURBO_ROOT$/apps/backend/tsconfig.json",
      "$TURBO_ROOT$/apps/backend/src/**",
      "$TURBO_ROOT$/bridges/claude-bridge/package.json",
      "$TURBO_ROOT$/bridges/claude-bridge/tsconfig.json",
      "$TURBO_ROOT$/bridges/claude-bridge/src/**",
      "$TURBO_ROOT$/bridges/codex-bridge/package.json",
      "$TURBO_ROOT$/bridges/codex-bridge/tsconfig.json",
      "$TURBO_ROOT$/bridges/codex-bridge/src/**",
      "$TURBO_ROOT$/bridges/acp-bridge/package.json",
      "$TURBO_ROOT$/bridges/acp-bridge/tsconfig.json",
      "$TURBO_ROOT$/bridges/acp-bridge/src/**",
      "$TURBO_ROOT$/bridges/cursor-bridge/package.json",
      "$TURBO_ROOT$/bridges/cursor-bridge/tsconfig.json",
      "$TURBO_ROOT$/bridges/cursor-bridge/src/**",
      "$TURBO_ROOT$/bridges/pi-bridge/package.json",
      "$TURBO_ROOT$/bridges/pi-bridge/tsconfig.json",
      "$TURBO_ROOT$/bridges/pi-bridge/src/**",
      // On-demand bridges stage the patches their runtime manifest names.
      "$TURBO_ROOT$/patches/**",
      "$TURBO_ROOT$/packages/protocol/package.json",
      "$TURBO_ROOT$/packages/protocol/tsconfig.json",
      "$TURBO_ROOT$/packages/protocol/src/**",
    ]) {
      expect(inputs).toContain(externalInput);
    }
  });

  test("publishing the CLI is gated on the packed-tarball smoke test", () => {
    // The smoke test installs the real tarball from a registry-style layout, so
    // it needs the network and stays out of the default suite. Chaining it into
    // publish is what stops a broken package reaching users unverified.
    const tasks = miseTasks();

    expect(tasks["smoke:cli"]?.run).toBe("bun run --cwd packages/cli smoke:pack");
    expect(tasks["publish:cli"]?.run).toContain("mise run smoke:cli");
    // The publish script picks the dist-tag from the version's update channel.
    expect(tasks["publish:cli"]?.run).toContain("bun scripts/publish-cli.ts");
    // The smoke script must verify the runtime dependencies actually resolve
    // from the installed layout, not just that the backend boots.
    expect(read("packages/cli/scripts/smoke-packed.ts")).toContain(
      "Bun.resolveSync(specifier, directory)",
    );
  });

  test("the Linux release build runs from the Mac through release:linux", () => {
    const tasks = miseTasks();
    expect(tasks["release:linux"]?.run).toBe("bun scripts/release-linux-remote.ts");
    // Its mode and flags are passed straight through to the script.
    expect(tasks["release:linux"]?.raw_args).toBe(true);
  });

  test("full tests run workspace, root, bridge, and protocol checks concurrently", () => {
    // The groups are independent, so they run at once rather than in sequence.
    // Behaviour is asserted properly in tests/unit/test-all.test.ts; this only
    // pins the shape of the orchestration.
    const source = read("scripts/test-all.ts");
    expect(source).toContain("Promise.all(");
    // Turbo filters are built from these package names.
    expect(source).toContain("`--filter=${name}`");
    expect(source).toContain('"@orkestrator/web-public"');
    expect(source).toContain('"orkestrator",');
    expect(source).toContain('command: "mise"');
    expect(source).toContain('args: ["run", "codex:protocol:check"]');
    expect(source).toContain('args: ["scripts/test-ios.ts"]');
    expect(source).toContain('dependencies.platform === "darwin"');
    // Never `process.exit`: it kills the process while the buffered group
    // output is still draining into the pipe that `| tee` creates, truncating
    // the failing group's log at the pipe buffer.
    expect(source).toContain("process.exitCode = status");
    expect(source).not.toContain("process.exit(status)");
    // A signal-terminated group (null status) must count as a failure.
    expect(source).toContain("result.status ?? 1");
  });

  test("full tests report every failing group instead of stopping at the first", () => {
    // With concurrency the other groups have already run, so surfacing them all
    // avoids a second full run just to see the next failure.
    const source = read("scripts/test-all.ts");
    expect(source).toContain("Failing groups:");
  });

  test("full tests cover bridge packages through a dedicated Turbo task", () => {
    const source = read("scripts/test-all.ts");
    expect(source).toContain("name: `bridges${suffix}`");
    expect(source).toContain('"test:bridge"');

    for (const bridge of BRIDGE_MANIFESTS) {
      const scripts =
        (JSON.parse(read(bridge)) as { scripts?: Record<string, string> }).scripts ?? {};
      expect(scripts.test).toBeUndefined();
      expect(scripts["test:bridge"]).toContain("--parallel=${ORKESTRATOR_TEST_WORKERS:-1}");
    }

    const turbo = JSON.parse(read("turbo.json")) as {
      tasks?: Record<string, { inputs?: string[]; passThroughEnv?: string[] }>;
    };
    expect(turbo.tasks?.["test:bridge"]?.inputs).toContain("$TURBO_ROOT$/bunfig.toml");
    expect(turbo.tasks?.["test:bridge"]?.passThroughEnv).toContain("ORKESTRATOR_TEST_WORKERS");
    expect(turbo.tasks?.["test:workspace"]?.inputs).toContain("$TURBO_ROOT$/tests/setup-node.ts");
    expect(turbo.tasks?.["test:workspace"]?.passThroughEnv).toContain(
      "ORKESTRATOR_TEST_TIMINGS_DIR",
    );
    // Without it the backend's Chromium tests miss browsers installed outside
    // Playwright's default cache, as in the container image.
    expect(turbo.tasks?.["test:workspace"]?.passThroughEnv).toContain("PLAYWRIGHT_BROWSERS_PATH");
  });

  test("bridge suites use the node preload without registering a browser DOM", () => {
    // Bridge tests exercise HTTP/process code. Happy DOM replaces Bun's native
    // fetch/Response classes and forces loopback tests to swap them back.
    for (const bridge of BRIDGE_MANIFESTS) {
      const scripts =
        (JSON.parse(read(bridge)) as { scripts?: Record<string, string> }).scripts ?? {};
      expect(scripts["test:bridge"]).toContain("--preload ../../tests/setup-node.ts");
      expect(scripts["test:bridge"]).not.toContain("register-dom");
      expect(scripts["test:bridge"]).not.toContain("tests/setup.ts");
    }
  });

  test("aggregate test tasks never replay a cached pass", () => {
    // A cache hit would let a group report success having executed nothing,
    // which is worth far less than the seconds it saves on a suite that still
    // tracks live flakes in docs/tests/flaky-tests/.
    const turbo = JSON.parse(read("turbo.json")) as {
      tasks?: Record<string, { cache?: boolean }>;
    };
    expect(turbo.tasks?.["test:bridge"]?.cache).toBe(false);
    expect(turbo.tasks?.["test:workspace"]?.cache).toBe(false);
    // `build` stays cacheable: it is the expensive dependency, and replaying it
    // does not weaken any assertion.
    expect(turbo.tasks?.build?.cache).not.toBe(false);
  });

  test("source-only workspace tests can overlap required production builds", () => {
    for (const configPath of [
      "apps/web/turbo.json",
      "apps/web-public/turbo.json",
      "apps/desktop/turbo.json",
      "packages/protocol/turbo.json",
    ]) {
      const config = JSON.parse(read(configPath)) as {
        tasks?: Record<string, { dependsOn?: string[] }>;
      };
      expect(config.tasks?.["test:workspace"]?.dependsOn, configPath).toEqual([]);
    }

    // These two suites consume built artifacts and inherit the root edge.
    expect(read("apps/backend/tests/standalone.test.ts")).toContain("apps/backend/dist/main.js");
    expect(read("packages/cli/tests/cli.test.ts")).toContain("dist");
    expect(read("scripts/test-all.ts")).toContain('"build",\n        "test:workspace"');
  });

  test("the aggregate runner relays interrupts to its detached groups", () => {
    // `detached` puts each group in its own process group, which is what lets a
    // watchdog kill a whole tree — and also what stops the terminal's Ctrl+C
    // from ever reaching it. Without this relay the suite's children outlive it.
    const source = read("scripts/test-all.ts");
    expect(source).toContain(
      'const interruptSignals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"]',
    );
    expect(source).toContain("process.once(signal, listener)");
    expect(source).toContain('terminateActiveGroups("SIGKILL")');
    // Handlers are removed once the run unwinds so repeated runs cannot stack.
    expect(source).toContain("process.off(signal, listener)");
  });

  test("aggregate Turbo groups stream task output instead of buffering it", () => {
    // `--output-logs=errors-only` buffers a whole Turbo run into one silent
    // window, which starves the runner's no-progress watchdog and gets a
    // healthy slow group killed. Turbo's default log order does the same per
    // task whenever it detects CI, so the order is pinned to `stream`.
    const source = read("scripts/test-all.ts");
    expect(source).not.toContain("--output-logs=errors-only");
    expect(source).toContain("--output-logs=new-only");
    expect(source).toContain('"--log-order=stream"');
    expect(source).not.toContain("--log-order=grouped");
  });

  test("Turbo uses its automatic worktree-shared cache", () => {
    expect(read("mise.toml")).not.toContain("--cache-dir");
    expect(read("scripts/test-all.ts")).not.toContain('"--cache-dir"');
  });

  test("provides a changed-tests fast path without weakening the full suite", () => {
    const tasks = miseTasks();
    expect(tasks.test?.run).toBe("bun scripts/test-all.ts");
    expect(tasks["test:changed"]?.run).toBe("bun scripts/test-all.ts");
    expect(tasks["test:changed"]?.env).toEqual({ ORKESTRATOR_TEST_AFFECTED: "1" });
  });

  test("the component e2e project never claims the agent-testing suite", () => {
    // `testMatch: "*.spec.ts"` expands to `**/*.spec.ts`, and `include:
    // ["**/*.ts"]` is just as greedy. Both would otherwise sweep in
    // e2e/agent-testing, whose specs drive a real profile's Electron and backend
    // stack through their own configs and whose tests need Bun types the shared
    // project deliberately does not load.
    const playwright = read("e2e/playwright.config.ts");
    expect(playwright).toContain(
      'testIgnore: ["agent-testing/**", "preview/**", "public-site/**"]',
    );

    const shared = JSON.parse(read("e2e/tsconfig.json")) as { exclude?: string[] };
    expect(shared.exclude).toContain("agent-testing");

    const agentTesting = JSON.parse(read("e2e/agent-testing/tsconfig.json")) as {
      compilerOptions?: { types?: string[] };
    };
    expect(agentTesting.compilerOptions?.types).toContain("bun");
  });

  test("test runners are configured to run test files in parallel", () => {
    // The suite is dominated by I/O waits, so file-level parallelism is where the
    // wall-clock win comes from. The workspace scripts take their bound from
    // ORKESTRATOR_TEST_WORKERS, which test-all sets for the Turbo group, and fall
    // back to a fixed count so a bare `bun run test:workspace` still works.
    const source = read("scripts/test-all.ts");
    expect(source).toContain("--parallel=");
    expect(source).toContain("ORKESTRATOR_TEST_WORKERS");

    for (const pkg of [
      "apps/web/package.json",
      "apps/backend/package.json",
      "apps/web-public/package.json",
      "packages/cli/package.json",
    ]) {
      const scripts = (JSON.parse(read(pkg)) as { scripts?: Record<string, string> }).scripts ?? {};
      expect(scripts.test).toContain("--parallel");
      // The backend takes its own larger pool first (see planWorkers).
      expect(scripts["test:workspace"]).toContain(
        pkg === "apps/backend/package.json"
          ? "--parallel=${ORKESTRATOR_BACKEND_TEST_WORKERS:-${ORKESTRATOR_TEST_WORKERS:-2}}"
          : "--parallel=${ORKESTRATOR_TEST_WORKERS:-2}",
      );
    }
  });

  test("the workspace worker count is never passed through Turbo's `--` separator", () => {
    // Turbo hashes passthrough arguments into the requested task *and its
    // dependencies*, so `-- --parallel=N` gave `bun run build` and `bun run test`
    // different `#build` hashes and re-ran `bun check && vite build` on every
    // alternation between the two commands.
    const source = read("scripts/test-all.ts");
    expect(source).not.toContain('"--",');

    const turbo = JSON.parse(read("turbo.json")) as {
      tasks?: Record<string, { passThroughEnv?: string[]; env?: string[] }>;
    };
    const workspaceTask = turbo.tasks?.["test:workspace"] ?? {};
    // passThroughEnv, not env: the worker count must reach the task without
    // becoming part of its hash.
    expect([...(workspaceTask.passThroughEnv ?? []), ...(workspaceTask.env ?? [])]).toContain(
      "ORKESTRATOR_TEST_WORKERS",
    );
    expect(workspaceTask.env ?? []).not.toContain("ORKESTRATOR_TEST_WORKERS");
  });

  test("a backend's build commit is part of the cache key of every task that embeds it", () => {
    // Turbo restores dist/** on a hit without running the build, so a commit
    // missing from the key would report whichever commit first filled the entry.
    const root = JSON.parse(read("turbo.json")) as {
      envMode?: string;
      globalPassThroughEnv?: string[];
      tasks: Record<string, { env?: string[] }>;
    };
    const cli = JSON.parse(read("packages/cli/turbo.json")) as {
      tasks: Record<string, { env?: string[] }>;
    };
    expect(root.tasks["@orkestrator/backend#build"]?.env).toEqual(["ORKESTRATOR_BUILD_COMMIT"]);
    expect(cli.tasks.build?.env).toEqual(["ORKESTRATOR_BUILD_COMMIT"]);
    // Strict mode passes it to the build through `env`; passthrough would not hash it.
    expect(root.envMode).toBeUndefined();
    expect(root.globalPassThroughEnv).not.toContain("ORKESTRATOR_BUILD_COMMIT");
    // Only those two. Elsewhere it would miss the renderer's and bridges' caches per commit.
    expect(root.tasks.build?.env).toBeUndefined();

    for (const script of ["apps/backend/scripts/build.ts", "packages/cli/scripts/build.ts"]) {
      expect(read(script), script).toMatch(
        /define:\s*\{\s*\.\.\.buildCommitDefine\(\),\s*__ORKESTRATOR_DISPATCH_HOLD__:\s*"false"\s*\}/,
      );
      expect(read(script), script).not.toContain("rev-parse");
    }
    const stamp = '"$(bun scripts/build-commit.ts)"';
    const taskRun = (name: string) => String(miseTasks()[name]?.run);
    for (const task of ["build", "build:desktop", "build:electron", "build:backend", "build:cli"]) {
      expect(taskRun(task), task).toStartWith(`ORKESTRATOR_BUILD_COMMIT=${stamp} bunx turbo `);
    }
    expect(taskRun("build:all")).toStartWith(`ORKESTRATOR_BUILD_COMMIT=${stamp} bunx turbo `);
    expect(taskRun("pack:cli")).toStartWith(`ORKESTRATOR_BUILD_COMMIT=${stamp} bun pm pack `);
  });

  test("test builds set no build commit, so they keep their cache and report null", () => {
    const tasks = miseTasks() as Record<string, MiseTask & { depends?: string[] }>;
    const commands = (name: string) => [tasks[name]?.run ?? []].flat().join("\n");
    expect(commands("build:cli:test")).toBe(
      "env -u ORKESTRATOR_BUILD_COMMIT bunx turbo --cwd . run build --filter=orkestrator",
    );
    expect(commands("build:all:test")).toBe(
      "env -u ORKESTRATOR_BUILD_COMMIT bunx turbo --cwd . run build",
    );
    for (const task of [
      "test:agent:browser",
      "test:agent:browser:isolated",
      "test:cli:scenarios",
    ]) {
      expect(tasks[task]?.depends, task).toContain("build:cli:test");
      expect(tasks[task]?.depends, task).not.toContain("build:cli");
    }
    for (const task of ["package:linux:unpacked:test", "test:package:security"]) {
      expect(commands(task), task).toContain("mise run build:all:test");
    }
    for (const entry of [
      "apps/desktop/scripts/dev/bridge-builds.ts",
      "apps/desktop/scripts/dev-test.ts",
    ]) {
      expect(read(entry), entry).not.toContain("ORKESTRATOR_BUILD_COMMIT");
    }
    // `dev:test` runs the backend from source, which has no embedded commit.
    expect(read("apps/desktop/electron/backend-process.ts")).toContain(
      'path.join(options.appRoot, "apps", "backend", "src", "main.ts")',
    );
  });

  test.each(["build:cli:test", "build:all:test"])(
    "%s removes the parent's stamp before invoking Turbo and bundling",
    (task) => {
      const fixture = mkdtempSync(path.join(os.tmpdir(), "ork-test-build-env-"));
      try {
        // Execute the real task command, replacing only the expensive Turbo
        // executable. Its replacement bundles the real backend constants.
        writeFileSync(
          path.join(fixture, "entry.ts"),
          `import { BUILD_COMMIT } from ${JSON.stringify(path.join(root, "apps/backend/src/core/constants.ts"))};\nconsole.log(JSON.stringify(BUILD_COMMIT));\n`,
        );
        writeFileSync(
          path.join(fixture, "capture.ts"),
          `import { buildCommitDefine } from ${JSON.stringify(path.join(root, "packages/protocol/src/node/build-commit.ts"))};
if ("ORKESTRATOR_BUILD_COMMIT" in process.env) throw new Error("Inherited stamp reached Turbo");
const result = await Bun.build({entrypoints:["./entry.ts"],outdir:"./dist",target:"bun",define:buildCommitDefine()});
if (!result.success) throw new Error("Bundle failed");
`,
        );
        writeFileSync(
          path.join(fixture, "bunx"),
          "#!/bin/sh\nexec bun --no-env-file ./capture.ts\n",
        );
        chmodSync(path.join(fixture, "bunx"), 0o755);
        const result = Bun.spawnSync(["sh", "-c", String(miseTasks()[task]?.run)], {
          cwd: fixture,
          env: {
            ...process.env,
            PATH: `${fixture}:${path.dirname(process.execPath)}:${process.env.PATH}`,
            ORKESTRATOR_BUILD_COMMIT: "abc1234",
          },
        });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        const bundle = Bun.spawnSync([process.execPath, "--no-env-file", "dist/entry.js"], {
          cwd: fixture,
        });
        expect(bundle.exitCode, bundle.stderr.toString()).toBe(0);
        expect(JSON.parse(bundle.stdout.toString())).toBeNull();
      } finally {
        rmSync(fixture, { recursive: true, force: true });
      }
    },
  );

  test("every Turbo task keeps the operator's temporary directory", () => {
    // Strict environment mode drops anything undeclared, so without this the
    // workspace and bridge suites fall back to /tmp and a private TMPDIR
    // cannot be swept after an aggregate run. Passthrough keeps it out of hashes.
    const turbo = JSON.parse(read("turbo.json")) as { globalPassThroughEnv?: string[] };
    expect(turbo.globalPassThroughEnv).toContain("TMPDIR");
  });

  test("desktop and standalone backends inherit the user's SSH agent through Turbo", () => {
    const turbo = JSON.parse(read("turbo.json")) as {
      tasks?: Record<string, { passThroughEnv?: string[] }>;
    };

    for (const task of ["dev", "dev:web", "start:web", "start:web-public"]) {
      expect(turbo.tasks?.[task]?.passThroughEnv, task).toContain("SSH_AUTH_SOCK");
    }
  });

  test("a build reuses its package's cached typecheck instead of re-running bun check", () => {
    // `build` used to run `bun check` itself in these packages, so a
    // validation typechecked them twice and the build's copy was never cached.
    for (const directory of ["apps/web", "apps/web-public", "apps/desktop", "packages/protocol"]) {
      const config = JSON.parse(read(`${directory}/turbo.json`)) as {
        tasks?: Record<string, { dependsOn?: string[] }>;
      };
      expect(config.tasks?.build?.dependsOn, directory).toEqual(["^build", "typecheck"]);
      const scripts =
        (JSON.parse(read(`${directory}/package.json`)) as { scripts?: Record<string, string> })
          .scripts ?? {};
      expect(scripts.build ?? "", directory).not.toContain("bun check");
      expect(scripts.typecheck, directory).toContain("bun check");
    }

    // The root `tests/` and `e2e/` projects are one cached Turbo root task.
    const turbo = JSON.parse(read("turbo.json")) as {
      tasks: Record<string, { inputs?: string[]; outputs?: string[] }>;
    };
    expect(turbo.tasks["//#typecheck:root"]?.outputs).toEqual([]);
    const rootScripts =
      (JSON.parse(read("package.json")) as { scripts?: Record<string, string> }).scripts ?? {};
    for (const project of [
      "tests/tsconfig.json",
      "e2e/tsconfig.json",
      "e2e/agent-testing/tsconfig.json",
    ]) {
      expect(rootScripts["typecheck:root"]).toContain(`bun check -p ${project}`);
    }
    expect(miseTasks().typecheck?.run).toBe("bunx turbo --cwd . run typecheck typecheck:root");
  });

  test("root commands are mise tasks and iOS tasks use Bun entrypoints", () => {
    const rootPackage = JSON.parse(read("package.json")) as { scripts?: Record<string, string> };
    const tasks = miseTasks();

    // Only Turbo root tasks (see mise-tasks.test.ts).
    expect(Object.keys(rootPackage.scripts ?? {})).toEqual(["typecheck:root"]);
    expect(tasks["dev:ios"]?.run).toBe("bun scripts/run-ios-simulator.ts");
    expect(tasks["test:ios"]?.run).toBe("bun scripts/test-ios.ts");
  });
});

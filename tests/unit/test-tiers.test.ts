import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { slowTestFiles, testTier, tierArguments, type TestTier } from "../../scripts/test-tiers";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const temporaryRoots: string[] = [];

function fixture(files: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "test-tier-fixture-"));
  temporaryRoots.push(root);
  const write = (file: string, value: string) => {
    const target = path.join(root, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  for (const [file, value] of Object.entries(files)) write(file, value);
  return { root, write };
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Whether the default tier's ignore patterns leave `file` out of the package's run. */
function ignoredByDefault(root: string, packageDirectory: string, file: string): boolean {
  return tierArguments("default", root, packageDirectory, ["."])!
    .filter((argument) => argument.startsWith("--path-ignore-patterns="))
    .some((argument) => new Bun.Glob(argument.slice("--path-ignore-patterns=".length)).match(file));
}

describe("test tier selection", () => {
  test("defaults only an absent or empty tier and rejects invalid values", () => {
    expect(testTier({})).toBe("default");
    expect(testTier({ ORKESTRATOR_TEST_TIER: "" })).toBe("default");
    for (const tier of ["default", "slow", "all"] as const)
      expect(testTier({ ORKESTRATOR_TEST_TIER: tier })).toBe(tier);
    expect(() => testTier({ ORKESTRATOR_TEST_TIER: "quick" })).toThrow(
      "ORKESTRATOR_TEST_TIER must be one of default, slow, all",
    );
  });

  test("real-time proxy deadline files run only in the slow tier", () => {
    for (const [pkg, file] of [
      ["apps/backend", "tests/gateway-proxy-idle-timers.test.ts"],
      ["packages/protocol", "src/node/preview-forward.test.ts"],
      ["packages/protocol", "src/node/command-capture-reap.integration.test.ts"],
    ]) {
      expect(tierArguments("slow", repositoryRoot, pkg!, ["."])).toContain(`./${file}`);
      expect(ignoredByDefault(repositoryRoot, pkg!, file!)).toBe(true);
    }
  });

  test("the relocated tmux runtime test runs only in the slow tier", () => {
    const pkg = "apps/backend";
    const file = "src/core/tmux/runtime.test.ts";
    expect(ignoredByDefault(repositoryRoot, pkg, file)).toBe(true);
    expect(tierArguments("slow", repositoryRoot, pkg, ["./src", "./tests"])).toContain(`./${file}`);
  });

  test("live and integration names are slow in the root group and the protocol package", () => {
    const { root } = fixture({
      "tests/unit/a.integration.test.ts": "",
      "tests/unit/b-live.test.ts": "",
      "tests/unit/c.live.test.ts": "",
      // A unit test of a `scripts/*-live.ts` benchmark is not itself live.
      "tests/unit/d-live-script.test.ts": "",
      "tests/unit/kept.test.ts": "",
      "e2e/agent-testing/listed.integration.test.ts": "",
      "e2e/agent-testing/unlisted.integration.test.ts": "",
      "packages/protocol/src/node/e.integration.test.ts": "",
      "packages/protocol/src/node/kept.test.ts": "",
    });
    const rootPaths = ["./tests", "./e2e/agent-testing/listed.integration.test.ts"];
    // Slow selection keeps only files under the root group's discovery roots,
    // though the scan finds live names across the repository.
    expect(tierArguments("slow", root, ".", rootPaths)).toEqual([
      "./e2e/agent-testing/listed.integration.test.ts",
      "./tests/unit/a.integration.test.ts",
      "./tests/unit/b-live.test.ts",
      "./tests/unit/c.live.test.ts",
    ]);
    for (const file of [
      "tests/unit/a.integration.test.ts",
      "tests/unit/b-live.test.ts",
      "tests/unit/c.live.test.ts",
      "e2e/agent-testing/listed.integration.test.ts",
    ])
      expect(ignoredByDefault(root, ".", file)).toBe(true);
    for (const file of ["tests/unit/d-live-script.test.ts", "tests/unit/kept.test.ts"])
      expect(ignoredByDefault(root, ".", file)).toBe(false);
    expect(tierArguments("slow", root, "packages/protocol", ["src"])).toEqual([
      "./src/node/e.integration.test.ts",
    ]);
    expect(ignoredByDefault(root, "packages/protocol", "src/node/e.integration.test.ts")).toBe(
      true,
    );
    expect(ignoredByDefault(root, "packages/protocol", "src/node/kept.test.ts")).toBe(false);
  });

  test("the DOM scan runs by default while diagnostic subprocess canaries stay slow", () => {
    const args = tierArguments("default", repositoryRoot, ".", ["./tests"])!;
    expect(args).not.toContain("--path-ignore-patterns=tests/unit/dom-absence-scan.test.ts");
    expect(args).toContain("--path-ignore-patterns=tests/unit/test-diagnostic-bounds.test.ts");
    expect(slowTestFiles(repositoryRoot, ".")).not.toContain("tests/unit/dom-absence-scan.test.ts");
  });

  test("slow discovery is sorted, deduplicated and excludes dependency directories", () => {
    const { root } = fixture({
      "apps/backend/tests/tmux-live.test.ts": "",
      "apps/backend/src/nested/example.live.test.ts": "",
      "apps/backend/src/kept.test.ts": "",
      "apps/backend/node_modules/dependency/example.live.test.ts": "",
    });
    expect(slowTestFiles(root, "apps/backend")).toEqual([
      "src/nested/example.live.test.ts",
      "tests/tmux-live.test.ts",
    ]);
  });

  test("slow discovery never enters build output, dependencies or hidden directories", () => {
    const { root } = fixture({
      "apps/backend/src/a.live.test.ts": "",
      "apps/backend/dist/locked/b.live.test.ts": "",
      "apps/backend/src/dist/c.live.test.ts": "",
      "apps/backend/.turbo/d.live.test.ts": "",
      "apps/backend/src/node_modules/e.live.test.ts": "",
      "apps/backend/tests/tmux-live.test.ts": "",
    });
    // An unreadable dist/ fails any scan that descends into it (flake 9909: a
    // concurrent build deleted dist/ entries mid-scan and the scan threw).
    const locked = path.join(root, "apps/backend/dist/locked");
    chmodSync(locked, 0o000);
    try {
      expect(slowTestFiles(root, "apps/backend")).toEqual([
        "src/a.live.test.ts",
        "tests/tmux-live.test.ts",
      ]);
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  test("literal slow-tier entries are selected only when the file exists", () => {
    const { root } = fixture({
      "tests/unit/test-all.test.ts": "",
      // A directory with a listed file's name is not a test file.
      "tests/unit/run-logged.test.ts/inner": "",
    });
    expect(slowTestFiles(root, ".")).toEqual(["tests/unit/test-all.test.ts"]);
  });

  test("slow discovery respects directories, individual files and path boundaries", () => {
    const { root } = fixture({
      "apps/backend/src/core/a.live.test.ts": "",
      "apps/backend/src/core/nested/b.integration.test.ts": "",
      "apps/backend/src/core-extra/c.live.test.ts": "",
      "apps/backend/tests/tmux.test.ts": "",
    });
    expect(tierArguments("slow", root, "apps/backend", ["./src/core/"])).toEqual([
      "./src/core/a.live.test.ts",
      "./src/core/nested/b.integration.test.ts",
    ]);
    expect(tierArguments("slow", root, "apps/backend", ["./src/core/a.live.test.ts"])).toEqual([
      "./src/core/a.live.test.ts",
    ]);
    expect(tierArguments("slow", root, "apps/backend", ["."])).toHaveLength(4);
    expect(tierArguments("slow", root, "apps/backend", ["src/missing"])).toBeUndefined();
  });

  test("packages with no slow files preserve normal selectors and skip an empty slow tier", () => {
    const { root } = fixture({ "packages/toolchain/src/kept.test.ts": "" });
    const selectors = ["./src"];
    expect(tierArguments("slow", root, "packages/toolchain", selectors)).toBeUndefined();
    for (const tier of ["default", "all"] as const) {
      const args = tierArguments(tier, root, "packages/toolchain", selectors);
      expect(args).toEqual(selectors);
      expect(args).not.toBe(selectors);
    }
    expect(selectors).toEqual(["./src"]);
  });
});

function packageFixture() {
  const context = fixture();
  context.write("scripts/placeholder", "");
  for (const file of [
    "bun-test-tier.ts",
    "test-progress-dots.ts",
    "test-report-dir.ts",
    "test-tiers.ts",
  ])
    copyFileSync(
      path.join(repositoryRoot, "scripts", file),
      path.join(context.root, "scripts", file),
    );
  const manifest = JSON.parse(
    readFileSync(path.join(repositoryRoot, "apps/backend/package.json"), "utf8"),
  ) as { scripts: Record<string, string> };
  context.write(
    "apps/backend/package.json",
    JSON.stringify({ scripts: { "test:workspace": manifest.scripts["test:workspace"] } }),
  );
  context.write("tests/setup-node.ts", 'process.env.TIER_PRELOAD_PROBE = "loaded";');
  return {
    ...context,
    cwd: path.join(context.root, "apps/backend"),
    environment(tier: string = "all"): NodeJS.ProcessEnv {
      const env: NodeJS.ProcessEnv = { ...process.env, ORKESTRATOR_TEST_TIER: tier };
      for (const name of ["NODE_ENV", "TIER_DOTENV_PROBE", "TIER_PRELOAD_PROBE"]) delete env[name];
      return {
        ...env,
        ORKESTRATOR_TEST_TIMINGS_DIR: "",
        ORKESTRATOR_BACKEND_TEST_WORKERS: "1",
      };
    },
  };
}

function selectedTest(name: string) {
  return `import { expect, test } from "bun:test";
test(${JSON.stringify(name)}, () => {
  expect(process.env.NODE_ENV).toBe("test");
  expect(process.env.TIER_DOTENV_PROBE).toBe("test");
  expect(process.env.TIER_PRELOAD_PROBE).toBe("loaded");
  console.log(${JSON.stringify("SELECTED:" + name)});
});`;
}

describe("package tier wrapper", () => {
  test("every package starts the wrapper without loading dotenv first", () => {
    const manifests = new Bun.Glob("{apps,bridges,packages}/*/package.json").scanSync({
      cwd: repositoryRoot,
    });
    let wrappers = 0;
    for (const file of manifests) {
      const manifest = JSON.parse(readFileSync(path.join(repositoryRoot, file), "utf8")) as {
        scripts?: Record<string, string>;
      };
      for (const command of Object.values(manifest.scripts ?? {})) {
        if (!command.includes("/bun-test-tier.ts")) continue;
        expect(command, file).toStartWith("bun --no-env-file ../../scripts/bun-test-tier.ts ");
        wrappers++;
      }
    }
    expect(wrappers).toBeGreaterThan(0);
  });

  test("the package command partitions tiers and leaves dotenv loading to bun test", () => {
    const context = packageFixture();
    context.write("apps/backend/.env", "TIER_DOTENV_PROBE=development\n");
    context.write("apps/backend/.env.test", "TIER_DOTENV_PROBE=test\n");
    const files = {
      "src/kept.test.ts": "kept",
      "tests/kept.test.ts": "tests",
      "src/core/review/validation-worker.queue.test.ts": "slow",
      "src/nested/example.live.test.ts": "live",
    };
    for (const [file, name] of Object.entries(files))
      context.write(`apps/backend/${file}`, selectedTest(name));
    const selected: Record<TestTier, string[]> = { default: [], slow: [], all: [] };
    for (const tier of ["default", "slow", "all"] as const) {
      const child = spawnSync(process.execPath, ["--no-env-file", "run", "test:workspace"], {
        cwd: context.cwd,
        env: context.environment(tier),
        encoding: "utf8",
        timeout: 10_000,
      });
      expect(child.status, child.stdout + child.stderr).toBe(0);
      selected[tier] = child.stdout
        .split("\n")
        .filter((line) => line.startsWith("SELECTED:"))
        .map((line) => line.slice("SELECTED:".length))
        .sort();
    }
    expect(selected.default).toEqual(["kept", "tests"]);
    expect(selected.slow).toEqual(["live", "slow"]);
    expect(selected.all).toEqual([...selected.default, ...selected.slow].sort());
  });

  test("an empty slow tier succeeds without running ordinary tests", () => {
    const context = packageFixture();
    context.write("apps/backend/src/kept.test.ts", 'throw new Error("must not run");');
    context.write("apps/backend/tests/kept.test.ts", 'throw new Error("must not run");');
    const child = spawnSync(process.execPath, ["--no-env-file", "run", "test:workspace"], {
      cwd: context.cwd,
      env: context.environment("slow"),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status, child.stdout + child.stderr).toBe(0);
    expect(child.stdout).toContain("No slow-tier tests in apps/backend.");
  });

  test("explicit caller environment values still override dotenv files", () => {
    const context = packageFixture();
    context.write("apps/backend/.env", "TIER_DOTENV_PROBE=development\n");
    context.write("apps/backend/.env.test", "TIER_DOTENV_PROBE=test\n");
    context.write(
      "apps/backend/src/environment.test.ts",
      'import { expect, test } from "bun:test"; test("caller override", () => expect(process.env.TIER_DOTENV_PROBE).toBe("caller"));',
    );
    context.write("apps/backend/tests/placeholder", "");
    const child = spawnSync(process.execPath, ["--no-env-file", "run", "test:workspace"], {
      cwd: context.cwd,
      env: { ...context.environment(), TIER_DOTENV_PROBE: "caller" },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status, child.stdout + child.stderr).toBe(0);
  });

  test("the real Bun tier writes passing cases with only-failures, dots and JUnit", () => {
    const context = packageFixture();
    context.write(
      "apps/backend/src/junit.test.ts",
      'import { test } from "bun:test"; test("report this pass", () => {});',
    );
    context.write("apps/backend/tests/placeholder", "");
    const reportDir = path.join(context.root, "reports");
    mkdirSync(reportDir);
    const child = spawnSync(process.execPath, ["--no-env-file", "run", "test:workspace"], {
      cwd: context.cwd,
      env: { ...context.environment(), ORKESTRATOR_TEST_REPORT_DIR: reportDir },
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status, child.stdout + child.stderr).toBe(0);
    const reports = readdirSync(reportDir).filter((name) => name.endsWith(".xml"));
    expect(reports).toHaveLength(1);
    const xml = path.join(reportDir, reports[0]!);
    expect(readFileSync(xml, "utf8")).toContain('name="report this pass"');
    expect(readFileSync(xml + ".cwd", "utf8")).toBe(realpathSync(context.cwd));
  });

  test("a failing child fails the package command with its diagnostics", () => {
    const context = packageFixture();
    context.write(
      "apps/backend/src/fail.test.ts",
      'import { test } from "bun:test"; test("fixture failure", () => { throw new Error("tier failure probe"); });',
    );
    context.write("apps/backend/tests/placeholder", "");
    const child = spawnSync(process.execPath, ["--no-env-file", "run", "test:workspace"], {
      cwd: context.cwd,
      env: context.environment(),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(child.status).toBe(1);
    expect(child.stdout + child.stderr).toContain("tier failure probe");
  });

  test("invalid tier and missing selectors fail before any test starts", () => {
    const context = packageFixture();
    context.write("apps/backend/src/kept.test.ts", 'throw new Error("must not run");');
    const invalid = spawnSync(process.execPath, ["--no-env-file", "run", "test:workspace"], {
      cwd: context.cwd,
      env: context.environment("unknown"),
      encoding: "utf8",
      timeout: 10_000,
    });
    expect(invalid.status).not.toBe(0);
    expect(invalid.stdout + invalid.stderr).toContain("ORKESTRATOR_TEST_TIER must be one of");
    const missing = spawnSync(
      process.execPath,
      ["--no-env-file", "../../scripts/bun-test-tier.ts", "apps/backend", "--"],
      { cwd: context.cwd, env: context.environment(), encoding: "utf8", timeout: 10_000 },
    );
    expect(missing.status).toBe(2);
    expect(missing.stderr).toContain("Usage:");
  });

  test.skipIf(process.platform === "win32").each(["natural exit", "SIGINT", "SIGTERM", "SIGHUP"])(
    "an inherited stderr writer cannot prevent %s after child exit",
    async (mode) => {
      const context = packageFixture();
      const stopped = path.join(context.root, "stop-writer");
      const finished = path.join(context.root, "writer-finished");
      const exited = path.join(context.root, "runner-exited");
      context.write(
        "writer.ts",
        `import { existsSync, writeFileSync } from "node:fs";
const timer = setInterval(() => {
  if (existsSync(${JSON.stringify(stopped)})) {
    clearInterval(timer);
    writeFileSync(${JSON.stringify(finished)}, "done");
  }
}, 10);
setTimeout(() => process.exit(2), 15000).unref();`,
      );
      context.write(
        "apps/backend/src/writer.test.ts",
        `import { test } from "bun:test";
test("inherited writer", () => {
  const writer = Bun.spawn([process.execPath, ${JSON.stringify(path.join(context.root, "writer.ts"))}], {
    stdin: "ignore", stdout: "ignore", stderr: "inherit", detached: true,
  });
  writer.unref();
  throw new Error("retained failure diagnostic");
});`,
      );
      // The copied wrapper announces the exact post-exit boundary. Widen only
      // its drain grace so signal tests can reliably hit that boundary on CI.
      const wrapper = path.join(context.root, "scripts/bun-test-tier.ts");
      let source = readFileSync(wrapper, "utf8").replace(
        "child = undefined;",
        `child = undefined; await Bun.write(${JSON.stringify(exited)}, "exited");`,
      );
      if (mode !== "natural exit")
        source = source.replace("drain.abort(), 250", "drain.abort(), 30000");
      writeFileSync(wrapper, source);
      const child = Bun.spawn(
        [process.execPath, "--no-env-file", wrapper, "apps/backend", "./src", "--"],
        {
          cwd: context.cwd,
          env: context.environment(),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 5000,
        },
      );
      const output = Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      try {
        while (!existsSync(exited) && child.exitCode === null && child.signalCode === null)
          await Bun.sleep(10);
        expect(existsSync(exited)).toBe(true);
        expect(existsSync(finished)).toBe(false);
        if (mode !== "natural exit") child.kill(mode as NodeJS.Signals);
        expect(await child.exited).toBe(
          mode === "natural exit"
            ? 1
            : 128 + { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[mode as "SIGINT" | "SIGTERM" | "SIGHUP"],
        );
        expect((await output).join("")).toContain("retained failure diagnostic");
      } finally {
        writeFileSync(stopped, "stop");
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child.exited;
        await output;
        const cleanupDeadline = performance.now() + 5000;
        while (!existsSync(finished) && performance.now() < cleanupDeadline) await Bun.sleep(10);
        expect(existsSync(finished)).toBe(true);
      }
    },
  );

  // Windows does not implement these Unix process-group signal semantics.
  test.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM", "SIGHUP"] as const)(
    "%s reaches the child and waits for its cleanup",
    async (signal) => {
      const context = packageFixture();
      const ready = path.join(context.root, "ready");
      const handled = path.join(context.root, "handled");
      context.write(
        "apps/backend/src/signal.test.ts",
        `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
process.on(${JSON.stringify(signal)}, () => {
  writeFileSync(${JSON.stringify(handled)}, ${JSON.stringify(signal)});
  process.exit(0);
});
test("wait for cancellation", async () => {
  writeFileSync(${JSON.stringify(ready)}, "ready");
  await new Promise(() => {});
}, 30000);`,
      );
      const child = Bun.spawn(
        [
          process.execPath,
          "--no-env-file",
          "../../scripts/bun-test-tier.ts",
          "apps/backend",
          "./src",
          "--",
        ],
        // Use one child process to isolate the wrapper's forwarding from Bun's
        // worker-pool signal behavior. The fixture group is always cleaned up.
        {
          cwd: context.cwd,
          env: context.environment(),
          stdout: "pipe",
          stderr: "pipe",
          detached: true,
        },
      );
      const output = Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      try {
        // The ready file is the readiness signal. A wrapper that exits first
        // ends the wait at once; otherwise the test's budget is only the hang
        // watchdog, so a slow host is never mistaken for a failed handoff.
        while (!existsSync(ready) && child.exitCode === null && child.signalCode === null)
          await new Promise((resolve) => setTimeout(resolve, 10));
        expect(existsSync(ready)).toBe(true);
        child.kill(signal);
        const exited = await child.exited;
        expect(exited).toBe(0);
        expect(readFileSync(handled, "utf8")).toBe(signal);
      } finally {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
        await child.exited;
        await output;
      }
    },
  );
});

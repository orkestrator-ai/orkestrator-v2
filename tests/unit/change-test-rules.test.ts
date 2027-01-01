import { Glob } from "bun";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { CHANGE_TEST_RULES_PATH, defaultSuiteExceptions } from "../../scripts/change-test-rules";
import { slowTestFiles } from "../../scripts/test-tiers";
import { testSchedulingPolicy } from "../../packages/protocol/src/node/host-test-scheduler";
import {
  matchesAny,
  parseChangeTestConfig,
} from "../../apps/backend/src/core/test-selection/config";
import { unwrapped } from "../../apps/backend/src/core/test-selection/wrappers";
import {
  checkoutTree,
  ignoredShardInputs,
  SHARD_PACKAGES,
  type ShardSourceTree,
} from "./ci-shard-inputs";

const root = path.resolve(import.meta.dir, "../..");
const config = parseChangeTestConfig({
  rules: readFileSync(CHANGE_TEST_RULES_PATH, "utf8"),
  scheduler: readFileSync(path.join(root, ".orkestrator-test-scheduler.json"), "utf8"),
});
const runnerOf = (file: string) =>
  config.runners.find((runner) => matchesAny(file, runner.files))?.command;

describe("this repository's test rules (.orkestrator-change-tests.json)", () => {
  test("are readable", () => {
    expect(config.problem).toBeUndefined();
    expect(config.declared).toBe(true);
  });

  test("come with a scheduler file that the validation worker accepts", () => {
    // The worker ignores the whole file when one rule breaks a limit, such as
    // more than 32 patterns in an `onDemand.when`, or when it is over 16 KiB.
    const scheduler = readFileSync(path.join(root, ".orkestrator-test-scheduler.json"), "utf8");
    expect(Buffer.byteLength(scheduler)).toBeLessThanOrEqual(16_384);
    const { profiles } = testSchedulingPolicy(JSON.parse(scheduler));
    expect(Object.keys(profiles)).toContain("mise run test:agent:browser:isolated");
  });

  test("leave out of the default suite exactly what scripts/test-tiers.ts does", () => {
    // Out of date? Run `bun scripts/change-test-rules.ts`.
    expect(config.fullSuite!.except).toEqual(defaultSuiteExceptions());
    const slow = slowTestFiles(root, "apps/backend").map((file) => `apps/backend/${file}`);
    expect(slow.length).toBeGreaterThan(0);
    for (const file of slow) {
      expect({ file, except: matchesAny(file, config.fullSuite!.except) }).toEqual({
        file,
        except: true,
      });
    }
  });

  test("run each kind of test file with the task that owns it", () => {
    expect(runnerOf("apps/web/src/App.test.tsx")).toContain("test:files");
    expect(runnerOf("e2e/TabStyles.spec.ts")).toContain("test:browser:files");
    expect(runnerOf("e2e/public-site/landing.spec.ts")).toContain("test:browser:public-files");
    expect(runnerOf("e2e/agent-testing/design-canvas.spec.ts")).toBeNull();
    expect(runnerOf("e2e/preview/any.spec.ts")).toBeNull();
    expect(runnerOf("e2e/agent-testing/mcp-probe-server.integration.test.ts")).toBeNull();
    // The unit tests beside those specs need no profile: the default suite runs them.
    const support = "e2e/agent-testing/process-tree.test.ts";
    expect(runnerOf(support)).toContain("test:files");
    expect(matchesAny(support, config.fullSuite!.except)).toBe(false);
  });

  test("build the backend before the tests that start its bundle", () => {
    // `test:files` builds nothing, and a new worktree has no `dist`.
    const files = [...new Glob("apps/backend/tests/standalone*.test.ts").scanSync(root)];
    // Either by its path or through `startBackend`, whose default entry it is.
    const bundled = files.filter((file) =>
      /apps\/backend\/dist\/main\.js|\bstartBackend\(/.test(
        readFileSync(path.join(root, file), "utf8"),
      ),
    );
    expect(bundled).toContain("apps/backend/tests/standalone.test.ts");
    expect(bundled).toContain("apps/backend/tests/standalone.lifecycle.test.ts");
    for (const file of bundled) {
      expect({ file, command: runnerOf(file) }).toEqual({
        file,
        command: "mise run build:backend && mise run test:files -- {files}",
      });
    }
  });

  test("never take a file that only skips itself for one that ran", () => {
    // `--allow-skipped` would let such a file pass the Test step.
    expect(runnerOf("apps/backend/src/any.test.ts")).toBe("mise run test:files -- {files}");
    const gated = config.runners.find(({ reason }) => reason?.includes("environment variable"))!;
    expect(gated.command).toBeNull();
    const files = gated.files.flatMap((pattern) =>
      pattern.includes("*") ? [...new Glob(pattern).scanSync(root)] : [pattern],
    );
    expect(files.length).toBeGreaterThan(gated.files.length);
    for (const file of files) {
      const source = existsSync(path.join(root, file))
        ? readFileSync(path.join(root, file), "utf8")
        : "";
      expect({ file, optIn: /process\.env/.test(source) && /skip/i.test(source) }).toEqual({
        file,
        optIn: true,
      });
      expect(runnerOf(file)).toBeNull();
    }
    // Skipped for want of a tool or a platform, not by choice: these do run.
    expect(runnerOf("apps/backend/tests/tmux-socket-owner-live.test.ts")).toContain("test:files");
  });

  test("take a suite in the logged runner for the suite itself, and no other command", () => {
    const suite = "mise run test:slow";
    for (const logged of [
      `mise run test:logged -- --name slow-tier -- ${suite}`,
      `mise run test:logged -- --name slow-tier --show-output -- ${suite}`,
      `mise run test:logged --name slow-tier -- ${suite}`,
      `mise run test:logged -- ${suite}`,
    ]) {
      expect(unwrapped(logged, config.wrappers)).toBe(suite);
    }
    for (const other of [
      `mise run test:contention -- --burners 4 -- ${suite}`,
      `bun scripts/test-under-contention.ts -- ${suite}`,
      `${suite} --rerun-each=5`,
      `CI=1 ${suite}`,
    ]) {
      expect(unwrapped(other, config.wrappers)).toBe(other);
      const logged = `mise run test:logged -- --name repro -- ${other}`;
      expect(unwrapped(logged, config.wrappers)).not.toBe(suite);
    }
    // The scheduler names the slow tier three times, for the same files.
    expect(config.onDemand.filter(({ command }) => command.includes("test:slow"))).toHaveLength(1);
  });

  test("never ask for the whole suite", () => {
    // It runs nightly. `package.json`, lockfiles and test setup have rules of their own.
    for (const { command } of config.suites) expect(command).not.toBe("mise run test");
  });

  test("add the tests that search the interface's files to a change of one", () => {
    const added = config.tests
      .filter(({ when }) => matchesAny("apps/web/src/components/sidebar/EnvironmentItem.tsx", when))
      .flatMap(({ files }) => files);
    expect(added).toContain("tests/unit/dark-mode-theme.test.ts");
    expect(added).toContain("tests/unit/source-guards.test.ts");
  });

  test("watch every file the CI shard check reads", () => {
    // `ci-workflows.test.ts` follows what the packages' sources import or name.
    // No import connects those files to it, so only its rule runs it for them.
    const checkout = checkoutTree();
    const read = new Set<string>();
    const recording: ShardSourceTree = {
      files: checkout.files,
      read(file) {
        read.add(file);
        return checkout.read(file);
      },
    };
    for (const flag of Object.keys(SHARD_PACKAGES) as (keyof typeof SHARD_PACKAGES)[]) {
      ignoredShardInputs(flag, recording);
    }
    expect(read.size).toBeGreaterThan(1_000);
    for (const file of ["tests/unit/ci-workflows.test.ts", "tests/unit/ci-shard-inputs.test.ts"]) {
      const when = config.tests
        .filter((rule) => rule.files.includes(file))
        .flatMap((rule) => rule.when);
      expect({ file, unwatched: [...read].filter((path) => !matchesAny(path, when)) }).toEqual({
        file,
        unwatched: [],
      });
    }
  });

  test("add the tests of a whole command group to a change of the contract", () => {
    // They import the group's list from its domain's index, which a change to
    // the modules behind it does not touch. The scan finds those in the domain's
    // own folder; the others need the rule.
    const domains = "packages/protocol/src/contract/domains";
    const imports = /import\s*\{([^}]*)\}\s*from\s*"([^"]+)"/g;
    const checkout = checkoutTree();
    const outside = [...checkout.files].filter(
      (file) =>
        /\.test\.tsx?$/.test(file) &&
        [...(checkout.read(file) ?? "").matchAll(imports)].some(([, names, from]) => {
          if (!/\b[A-Z_]+_COMMANDS\b/.test(names!)) return false;
          const target = from!.startsWith(".")
            ? path.posix.join(path.posix.dirname(file), from!.replace(/\/index\.js$/, ""))
            : from!.replace("@orkestrator/protocol/", "packages/protocol/src/");
          return path.posix.dirname(target) === domains && target !== path.posix.dirname(file);
        }),
    );
    expect(outside).toContain("apps/web/src/test/environments-results.test.ts");
    expect(outside).toContain(`${domains}/git-pull-requests.test.ts`);
    const added = config.tests
      .filter(({ when }) => matchesAny(`${domains}/environments/commands.ts`, when))
      .flatMap(({ files }) => files);
    expect(outside.filter((file) => !added.includes(file))).toEqual([]);
  });

  test("name only mise tasks and files that exist", () => {
    const tasks = readFileSync(path.join(root, "mise.toml"), "utf8");
    const commands = [
      ...config.runners.flatMap(({ command }) => (command ? [command] : [])),
      ...config.checks,
      ...config.documentation!.checks,
      ...config.suites.map(({ command }) => command),
      config.fullSuite!.command,
    ];
    for (const command of commands) {
      const task = /^mise run ([\w:-]+)/.exec(command)?.[1];
      expect({
        command,
        known: tasks.includes(`[tasks."${task}"]`) || tasks.includes(`[tasks.${task}]`),
      }).toEqual({ command, known: true });
    }
    for (const { when } of config.suites) {
      for (const pattern of when.filter((entry) => !entry.includes("*"))) {
        expect({ pattern, exists: existsSync(path.join(root, pattern)) }).toEqual({
          pattern,
          exists: true,
        });
      }
    }
  });
});

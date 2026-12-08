// The root group's DOM and node invocations (plan item 3004, V-7). Kept apart
// from test-all.test.ts, which is over the file-size guideline and in the slow
// tier; nothing here starts a process.
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createTestAdmission } from "../../scripts/test-admission";
import {
  buildConcurrentGroups,
  GUARD_STAGE_TEST_FILES,
  planWorkers,
  runAllTests,
  type CommandResult,
  type TestAllDependencies,
  type TestGroup,
} from "../../scripts/test-all";
import {
  CONTENTION_SENSITIVE_SUFFIX,
  ROOT_DOM_GROUP,
  ROOT_NODE_GROUP,
  rootNodeTestPaths,
  splitRootWorkers,
} from "../../scripts/root-test-groups";
import { NODE_ONLY_TEST_ENV, ROOT_NODE_TEST_FILES } from "../../scripts/root-test-sets";
import { SLOW_TESTS } from "../../scripts/test-tiers";

const slowFile = (file: string) =>
  (SLOW_TESTS["."] ?? []).some((pattern) => new Bun.Glob(pattern).match(file));

function rootGroups(groups: TestGroup[]) {
  return {
    dom: groups.find((group) => group.name === ROOT_DOM_GROUP),
    node: groups.find((group) => group.name === ROOT_NODE_GROUP),
  };
}

describe("splitting the root group", () => {
  test("one root worker: the two invocations share the lane one after the other", () => {
    expect(splitRootWorkers(1)).toEqual({ dom: 1, node: 1, sequential: true });
    expect(splitRootWorkers(0)).toEqual({ dom: 1, node: 1, sequential: true });
  });

  test("two or more: side by side, splitting the root share", () => {
    expect(splitRootWorkers(2)).toEqual({ dom: 1, node: 1, sequential: false });
    expect(splitRootWorkers(3)).toEqual({ dom: 2, node: 1, sequential: false });
    expect(splitRootWorkers(4)).toEqual({ dom: 2, node: 2, sequential: false });
  });

  test("never uses more workers at once than the plan gave root", () => {
    for (let cores = 1; cores <= 64; cores += 1) {
      const plan = planWorkers(cores);
      const groups = buildConcurrentGroups(cores);
      const { dom, node } = rootGroups(groups);
      const concurrentRoot = node!.after
        ? Math.max(dom!.workers!, node!.workers!)
        : dom!.workers! + node!.workers!;
      expect({ cores, concurrentRoot }).toEqual({
        cores,
        concurrentRoot: Math.min(plan.root, Math.max(1, cores)),
      });
      for (const group of [dom!, node!])
        expect(group.args).toContain(`--parallel=${group.workers}`);
    }
  });

  test("16-core reservations include the workspace backend override", () => {
    const groups = buildConcurrentGroups(16);
    const workspace = groups.find(({ args }) => args.includes("test:workspace"));
    expect(workspace?.workers).toBe(6);
    expect(
      groups.filter(({ after }) => !after).reduce((sum, group) => sum + (group.workers ?? 1), 0),
    ).toBe(10);
  });

  test("on a 16-core host: the DOM set first, then the node set, one worker each", () => {
    const { dom, node } = rootGroups(buildConcurrentGroups(16));
    expect(dom!.workers).toBe(1);
    expect(dom!.env).toBeUndefined();
    expect(dom!.after).toBeUndefined();
    expect(node!.workers).toBe(1);
    expect(node!.after).toBe(ROOT_DOM_GROUP);
    expect(node!.env).toEqual({ [NODE_ONLY_TEST_ENV]: "1" });
    expect(node!.command).toBe("bun");
    expect(node!.args[0]).toBe("test");
    expect(node!.args).toEqual(expect.arrayContaining(["--only-failures", "--dots"]));
  });

  test("the DOM set leaves out every node-set file, and the node set runs them by path", () => {
    const { dom, node } = rootGroups(buildConcurrentGroups(16));
    expect(dom!.args.slice(0, 2)).toEqual(["test", "./tests"]);
    for (const file of ROOT_NODE_TEST_FILES) {
      expect(dom!.args).toContain(`--path-ignore-patterns=${file}`);
      if (!slowFile(file)) expect(node!.args).toContain(`./${file}`);
    }
    // The default tier: no slow-tier node file is run by path.
    expect(
      node!.args
        .filter((argument) => argument.startsWith("./"))
        .every((argument) => !slowFile(argument.slice(2))),
    ).toBe(true);
  });

  test("tiers: slow runs only slow node files, all runs every node file", () => {
    const slow = rootNodeTestPaths("slow");
    const all = rootNodeTestPaths("all");
    const fallback = rootNodeTestPaths("default");
    expect(all).toHaveLength(ROOT_NODE_TEST_FILES.length);
    expect(slow.length + fallback.length).toBe(all.length);
    expect(slow.every((file) => slowFile(file.slice(2)))).toBe(true);

    const { dom, node } = rootGroups(buildConcurrentGroups(16, false, undefined, "slow"));
    // The slow DOM set is an explicit file list without the node-set files.
    expect(dom!.args.some((argument) => argument.startsWith("--path-ignore-patterns"))).toBe(false);
    for (const file of slow) expect(dom!.args).not.toContain(file);
    if (slow.length > 0) expect(node!.args).toEqual(expect.arrayContaining(slow));
  });

  test("the guard stage's files are left out of both invocations after it ran", () => {
    const { dom, node } = rootGroups(
      buildConcurrentGroups(16, false, undefined, "default", undefined, true),
    );
    for (const file of GUARD_STAGE_TEST_FILES) {
      expect(dom!.args).toContain(`--path-ignore-patterns=${file}`);
      expect(node!.args).toContain(`--path-ignore-patterns=${file}`);
    }
  });

  test("each invocation keeps its own durations file", () => {
    const { dom, node } = rootGroups(buildConcurrentGroups(16, false, "/timings"));
    expect(dom!.args).toContain(path.join("/timings", "root.json"));
    expect(node!.args).toContain(path.join("/timings", "root-node.json"));
  });

  test("an affected run passes the same change selection to both", () => {
    const { dom, node } = rootGroups(
      buildConcurrentGroups(16, { base: "abc123", changedTestFiles: [] }),
    );
    for (const group of [dom!, node!]) {
      expect(group.args).toContain("--changed=abc123");
      expect(group.args).toContain("--pass-with-no-tests");
    }
  });

  test("a run without the root group has neither invocation", () => {
    const groups = buildConcurrentGroups(
      16,
      false,
      undefined,
      "default",
      new Set(["bridges"] as const),
    );
    expect(rootGroups(groups)).toEqual({ dom: undefined, node: undefined });
  });
});

describe("running the split root group", () => {
  function dependencies(cores: number, statusByName: Record<string, number> = {}) {
    const events: string[] = [];
    const environments = new Map<string, NodeJS.ProcessEnv>();
    const deps: Partial<TestAllDependencies> = {
      env: { ORKESTRATOR_TEST_GROUPS: "root", TEST_ALL_MARKER: "kept" },
      cores,
      exists: () => false,
      platform: "linux",
      root: "/test/repository",
      log: () => undefined,
      runGroup: async (group, env): Promise<CommandResult> => {
        events.push(`start ${group.name}`);
        environments.set(group.name, env);
        await Bun.sleep(5);
        events.push(`end ${group.name}`);
        return { status: statusByName[group.name] ?? 0 };
      },
    };
    return { deps, events, environments };
  }

  test("with one root worker the node set starts only after the DOM set finished", async () => {
    const { deps, events, environments } = dependencies(16);
    expect(await runAllTests(deps)).toBe(0);
    // The tolerant and the contention-sensitive root lanes each keep the order.
    const sensitive = (event: string) => event.endsWith(CONTENTION_SENSITIVE_SUFFIX);
    const lane = (suffix: string) => [
      `start ${ROOT_DOM_GROUP}${suffix}`,
      `end ${ROOT_DOM_GROUP}${suffix}`,
      `start ${ROOT_NODE_GROUP}${suffix}`,
      `end ${ROOT_NODE_GROUP}${suffix}`,
    ];
    expect(events.filter((event) => !sensitive(event))).toEqual(lane(""));
    expect(events.filter(sensitive)).toEqual(lane(CONTENTION_SENSITIVE_SUFFIX));
    expect(environments.get(ROOT_NODE_GROUP)![NODE_ONLY_TEST_ENV]).toBe("1");
    expect(environments.get(ROOT_NODE_GROUP)!.TEST_ALL_MARKER).toBe("kept");
    expect(environments.get(ROOT_DOM_GROUP)![NODE_ONLY_TEST_ENV]).toBeUndefined();
  });

  test("an exclusive aggregate cannot take the suite between sensitive root invocations", async () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "root-lane-admission-"));
    const env = {
      ORKESTRATOR_TEST_GROUPS: "root",
      ORKESTRATOR_TEST_SCHEDULER_DIR: fixture,
      ORKESTRATOR_TEST_HOST_WORKERS: "16",
      ORKESTRATOR_TEST_HOST_MEMORY_MIB: "8192",
    };
    const queued = Promise.withResolvers<void>();
    mkdirSync(path.join(fixture, "competitor"));
    const competitor = createTestAdmission(
      path.join(fixture, "competitor"),
      env,
      (message) => {
        if (message.startsWith("QUEUED")) queued.resolve();
      },
      { exclusiveSuite: true, usageScope: fixture, queuePollMs: 5 },
    );
    const events: string[] = [];
    let otherRun: Promise<CommandResult> | undefined;
    try {
      const status = await runAllTests({
        ...dependencies(16).deps,
        env,
        root: fixture,
        createAdmission: (root, environment, log, options) =>
          createTestAdmission(root, environment, log, {
            ...options,
            usageScope: fixture,
            queuePollMs: 5,
          }),
        runGroup: async (group) => {
          events.push(group.name);
          // Only contention-sensitive groups hold the complete-run lock.
          if (group.name === ROOT_DOM_GROUP + CONTENTION_SENSITIVE_SUFFIX) {
            otherRun = competitor.run(
              { name: "competitor", command: "bun", args: [] },
              async () => {
                events.push("competitor");
                return { status: 0 };
              },
            );
            await queued.promise;
          }
          return { status: 0 };
        },
      });
      expect(status).toBe(0);
      expect((await otherRun)?.status).toBe(0);
      const sensitive = events.filter(
        (name) => !name.startsWith("root") || name.endsWith(CONTENTION_SENSITIVE_SUFFIX),
      );
      expect(sensitive).toEqual([
        ROOT_DOM_GROUP + CONTENTION_SENSITIVE_SUFFIX,
        ROOT_NODE_GROUP + CONTENTION_SENSITIVE_SUFFIX,
        "competitor",
      ]);
    } finally {
      competitor.cancel();
      await otherRun;
      competitor.close();
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  test("the node set still runs and reports when the DOM set failed", async () => {
    const { deps, events } = dependencies(16, { [ROOT_DOM_GROUP]: 1 });
    expect(await runAllTests({ ...deps, rerunFailedFiles: false })).toBe(1);
    expect(events).toContain(`start ${ROOT_NODE_GROUP}`);
  });

  test("with two root workers both start at once", async () => {
    // Seven cores is the one plan that gives root two workers.
    expect(planWorkers(7).root).toBe(2);
    const { deps, events } = dependencies(7);
    expect(await runAllTests(deps)).toBe(0);
    expect(events.slice(0, 2).sort()).toEqual(
      [`start ${ROOT_DOM_GROUP}`, `start ${ROOT_NODE_GROUP}`].sort(),
    );
  });

  test("a failing node-set file reruns alone without the DOM preload", async () => {
    const file = ROOT_NODE_TEST_FILES[0]!;
    const reruns: { group: TestGroup; env: NodeJS.ProcessEnv }[] = [];
    const deps: Partial<TestAllDependencies> = {
      ...dependencies(16).deps,
      rerunFailedFiles: true,
      resolveRerun: (prefix) =>
        prefix === "" ? { directory: ".", flags: ["--parallel=1"] } : undefined,
      runGroup: async (group, env): Promise<CommandResult> => {
        if (group.name.startsWith("rerun ")) {
          reruns.push({ group, env });
          return { status: 0 };
        }
        return group.name === ROOT_NODE_GROUP
          ? { status: 1, failingFiles: [{ taskPrefix: "", file }] }
          : { status: 0 };
      },
    };
    expect(await runAllTests(deps)).toBe(1);
    expect(reruns).toHaveLength(1);
    expect(reruns[0]!.group.args.slice(0, 2)).toEqual(["test", `./${file}`]);
    expect(reruns[0]!.env[NODE_ONLY_TEST_ENV]).toBe("1");
  });
});

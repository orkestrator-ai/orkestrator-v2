/**
 * Contention classes (`scripts/test-tiers.ts`): which test files may run on a
 * busy host, how the package wrapper and the aggregate runner select them, and
 * how a run splits into groups that start at once and groups that wait.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  CONTENTION_SENSITIVE_TESTS,
  contentionSensitiveTestFiles,
  SLOW_TESTS,
  TEST_CONTENTION_ENV,
  testContention,
  tierArguments,
} from "../../scripts/test-tiers";
import {
  buildConcurrentGroups,
  buildRunGroups,
  ROOT_TEST_PATHS,
  runAllTests,
  TEST_CONTENTION_SPLIT_ENV,
  TEST_TIMINGS_DIRECTORY_ENV,
  type CommandResult,
  type TestGroup,
} from "../../scripts/test-all";
import { CONTENTION_SENSITIVE_SUFFIX } from "../../scripts/root-test-groups";
import { isContentionSensitiveTestFile, isSlowTestFile } from "../../scripts/test-files";

const repositoryRoot = path.resolve(import.meta.dir, "../..");
const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(files: readonly string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "test-contention-classes-"));
  temporaryRoots.push(root);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), "");
  }
  return root;
}

/** A package with a literal sensitive entry, and that entry. */
function literalSensitiveEntry(): { directory: string; file: string } {
  for (const [directory, patterns] of Object.entries(CONTENTION_SENSITIVE_TESTS)) {
    const file = patterns.find((pattern) => !/[*?[\]{}!]/.test(pattern));
    if (file) return { directory, file };
  }
  throw new Error("CONTENTION_SENSITIVE_TESTS has no literal entry");
}

describe("the contention-sensitive list", () => {
  test("names only existing default-tier test files", () => {
    for (const [directory, patterns] of Object.entries(CONTENTION_SENSITIVE_TESTS)) {
      const owner = { directory, flags: [], discoveryPaths: ["."] };
      expect(patterns.length).toBeGreaterThan(0);
      for (const pattern of patterns) {
        if (/[*?[\]{}!]/.test(pattern)) continue;
        const file = directory === "." ? pattern : `${directory}/${pattern}`;
        expect({ file, exists: existsSync(path.join(repositoryRoot, file)) }).toEqual({
          file,
          exists: true,
        });
        // A slow-tier file is already sensitive; listing it twice hides a move.
        expect({ file, slow: isSlowTestFile(file, owner) }).toEqual({ file, slow: false });
        expect(isContentionSensitiveTestFile(file, owner)).toBe(true);
      }
      expect(contentionSensitiveTestFiles(repositoryRoot, directory).length).toBeGreaterThan(0);
    }
  });

  test.each(["default", "all"] as const)(
    "%s admits the SIGKILL recovery fixture only after waiting for capacity",
    (tier) => {
      const file = "src/core/build-pipeline/service-recovery.test.ts";
      const paths = ["src", "tests"];
      const select = (group: "tolerant" | "sensitive") =>
        tierArguments(tier, repositoryRoot, "apps/backend", paths, group);
      expect(select("tolerant")).toContain(`--path-ignore-patterns=${file}`);
      expect(select("sensitive")).toContain(`./${file}`);
    },
  );

  test("the root sweep keeps both deadline-driven owners out of the tolerant pool", () => {
    const bandwidthMeter = "e2e/agent-testing/remote-bandwidth-meter.test.ts";
    const uiPerf = "tests/unit/multi-environment-ui-perf.integration.test.ts";
    const tolerant = tierArguments("all", repositoryRoot, ".", ROOT_TEST_PATHS, "tolerant");
    expect(tolerant).toContain(`--path-ignore-patterns=${bandwidthMeter}`);
    expect(tolerant).toContain("--path-ignore-patterns=**/*.integration.test.ts");
    expect(tierArguments("default", repositoryRoot, ".", ROOT_TEST_PATHS, "sensitive")).toContain(
      `./${bandwidthMeter}`,
    );
    expect(tierArguments("slow", repositoryRoot, ".", ROOT_TEST_PATHS, "sensitive")).toContain(
      `./${uiPerf}`,
    );
    const sensitiveAll = tierArguments("all", repositoryRoot, ".", ROOT_TEST_PATHS, "sensitive");
    expect(sensitiveAll).toContain(`./${bandwidthMeter}`);
    expect(sensitiveAll).toContain(`./${uiPerf}`);
  });

  test("every slow-tier file is contention-sensitive", () => {
    const owner = { directory: "apps/backend", flags: [], discoveryPaths: ["."] };
    const slow = SLOW_TESTS["apps/backend"]!.find((pattern) => !pattern.includes("*"))!;
    expect(isContentionSensitiveTestFile(`apps/backend/${slow}`, owner)).toBe(true);
    expect(isContentionSensitiveTestFile("apps/backend/src/not-listed.test.ts", owner)).toBe(false);
  });
});

describe("contention selection", () => {
  test("reads an absent or empty class as both, and rejects anything else", () => {
    expect(testContention({})).toBeUndefined();
    expect(testContention({ [TEST_CONTENTION_ENV]: "" })).toBeUndefined();
    expect(testContention({ [TEST_CONTENTION_ENV]: "tolerant" })).toBe("tolerant");
    expect(testContention({ [TEST_CONTENTION_ENV]: "sensitive" })).toBe("sensitive");
    expect(() => testContention({ [TEST_CONTENTION_ENV]: "quiet" })).toThrow(
      "ORKESTRATOR_TEST_CONTENTION must be one of tolerant, sensitive",
    );
  });

  test("each tier's classes partition its files", () => {
    const { directory, file } = literalSensitiveEntry();
    const slow = SLOW_TESTS[directory]?.find((pattern) => !/[*?[\]{}!]/.test(pattern));
    const files = [file, "src/plain.test.ts", ...(slow ? [slow] : [])].map((entry) =>
      directory === "." ? entry : `${directory}/${entry}`,
    );
    const root = fixture(files);
    const ignores = (args: string[] | undefined) =>
      (args ?? []).filter((arg) => arg.startsWith("--path-ignore-patterns="));

    // Tolerant: the discovery roots, minus slow and sensitive files.
    for (const tier of ["default", "all"] as const) {
      const tolerant = tierArguments(tier, root, directory, ["."], "tolerant")!;
      expect(tolerant[0]).toBe(".");
      expect(ignores(tolerant)).toContain(`--path-ignore-patterns=${file}`);
      for (const pattern of SLOW_TESTS[directory] ?? [])
        expect(ignores(tolerant)).toContain(`--path-ignore-patterns=${pattern}`);
    }
    expect(tierArguments("slow", root, directory, ["."], "tolerant")).toBeUndefined();

    // Sensitive: explicit files only.
    expect(tierArguments("default", root, directory, ["."], "sensitive")).toEqual([`./${file}`]);
    if (slow) {
      expect(tierArguments("slow", root, directory, ["."], "sensitive")).toEqual([`./${slow}`]);
      expect(tierArguments("all", root, directory, ["."], "sensitive")).toEqual(
        [`./${file}`, `./${slow}`].sort(),
      );
    }
    // No class: the whole tier, exactly as before.
    expect(tierArguments("default", root, directory, ["."])).toEqual([
      ".",
      ...(SLOW_TESTS[directory] ?? []).map((pattern) => `--path-ignore-patterns=${pattern}`),
    ]);
    expect(tierArguments("all", root, directory, ["."])).toEqual(["."]);
  });

  test("a package without sensitive files has no sensitive selection in the default tier", () => {
    const root = fixture(["packages/none/src/plain.test.ts"]);
    expect(tierArguments("default", root, "packages/none", ["src"], "sensitive")).toBeUndefined();
  });
});

describe("a split aggregate run", () => {
  const names = (groups: TestGroup[]) => groups.map((group) => group.name);

  test("the default tier runs tolerant groups and separate sensitive groups", () => {
    const groups = buildRunGroups(true, 16, false, "/timings");
    const tolerant = groups.filter((group) => group.contention === "tolerant");
    const sensitive = groups.filter((group) => group.contention === "sensitive");
    expect(tolerant.length + sensitive.length).toBe(groups.length);
    // The tolerant groups are the unsplit run's groups, same names, same order.
    expect(names(tolerant)).toEqual(names(buildConcurrentGroups(16, false, "/timings")));
    expect(sensitive.length).toBeGreaterThan(0);
    for (const group of sensitive)
      expect(group.name.endsWith(CONTENTION_SENSITIVE_SUFFIX)).toBe(true);
    // The protocol check runs once, with the tolerant groups.
    expect(names(groups).filter((name) => name === "codex protocol lockfile")).toHaveLength(1);
    // Turbo groups carry their class to the package wrapper.
    for (const group of groups.filter((candidate) => candidate.args.includes("turbo")))
      expect(group.env?.[TEST_CONTENTION_ENV]).toBe(group.contention);
  });

  test("the sensitive workspace group queues after the tolerant one and keeps its own durations", () => {
    const groups = buildRunGroups(true, 16, false, "/timings", "all");
    const workspaces = groups.filter((group) => group.args.includes("test:workspace"));
    expect(workspaces.map((group) => group.contention)).toEqual(["tolerant", "sensitive"]);
    expect(workspaces[1]!.startsAfter).toBe(workspaces[0]!.name);
    expect(workspaces[1]!.env?.[TEST_TIMINGS_DIRECTORY_ENV]).toBe(
      path.join("/timings", "contention-sensitive"),
    );
    expect(workspaces[0]!.env?.[TEST_TIMINGS_DIRECTORY_ENV]).toBeUndefined();
  });

  test("the slow tier is all sensitive and keeps its group names", () => {
    const split = buildRunGroups(true, 16, false, undefined, "slow");
    expect(split.every((group) => group.contention === "sensitive")).toBe(true);
    expect(names(split)).toEqual(names(buildConcurrentGroups(16, false, undefined, "slow")));
  });

  test("unsplit, the run is the previous unmarked groups", () => {
    const unsplit = buildRunGroups(false, 16);
    expect(unsplit).toEqual(buildConcurrentGroups(16));
    expect(unsplit.some((group) => group.contention !== undefined)).toBe(false);
  });

  test.each(["tolerant", "sensitive"])(
    "the unsplit runner clears an inherited %s selector from package groups",
    async (selector) => {
      const packageEnvs: NodeJS.ProcessEnv[] = [];
      expect(
        await runAllTests({
          env: {
            [TEST_CONTENTION_SPLIT_ENV]: "0",
            [TEST_CONTENTION_ENV]: selector,
            ORKESTRATOR_TEST_GROUPS: "workspace,bridges",
          },
          exists: () => false,
          log: () => {},
          runGroup: async (group, env) => {
            if (group.args.includes("turbo")) packageEnvs.push(env);
            return { status: 0 };
          },
        }),
      ).toBe(0);
      expect(packageEnvs).toHaveLength(2);
      for (const env of packageEnvs) expect(env[TEST_CONTENTION_ENV]).toBeUndefined();
    },
  );

  test("the runner starts the sensitive workspace group only after the tolerant one", async () => {
    const events: string[] = [];
    let releaseWorkspace!: () => void;
    const workspaceGate = new Promise<void>((resolve) => {
      releaseWorkspace = resolve;
    });
    const logs: string[] = [];
    const run = runAllTests({
      env: { [TEST_CONTENTION_SPLIT_ENV]: "1", ORKESTRATOR_TEST_TIER: "all" },
      cores: 16,
      exists: () => false,
      platform: "linux",
      root: "/test/repository",
      log: (line) => logs.push(line),
      runGroup: async (group): Promise<CommandResult> => {
        events.push(`start ${group.name}`);
        if (group.args.includes("test:workspace") && group.contention === "tolerant")
          await workspaceGate;
        events.push(`end ${group.name}`);
        return { status: 0 };
      },
    });
    const deadline = Date.now() + 10_000;
    while (!events.some((event) => event.startsWith("start bridges")) && Date.now() < deadline)
      await Bun.sleep(5);
    expect(
      events.some(
        (event) => event.includes(CONTENTION_SENSITIVE_SUFFIX) && event.includes("workspace"),
      ),
    ).toBe(false);
    releaseWorkspace();
    expect(await run).toBe(0);
    const tolerantEnd = events.findIndex(
      (event) => event.startsWith("end workspace") && !event.includes(CONTENTION_SENSITIVE_SUFFIX),
    );
    const sensitiveStart = events.findIndex(
      (event) => event.startsWith("start workspace") && event.includes(CONTENTION_SENSITIVE_SUFFIX),
    );
    expect(tolerantEnd).toBeGreaterThanOrEqual(0);
    expect(sensitiveStart).toBeGreaterThan(tolerantEnd);
    expect(logs.some((line) => line.includes("contention-tolerant group(s) start at once"))).toBe(
      true,
    );
  });
});

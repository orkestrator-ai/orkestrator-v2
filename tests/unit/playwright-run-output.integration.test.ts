import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LAST_RUN_FILE_ENV, RUN_OUTPUT_ENV } from "../playwright-run-output";
import { PARENT_TMPDIR_ENV } from "../temp-sweep";

// Playwright writes its last-run file after the global teardown and reads it
// before the global setup, so only a real runner shows that a run publishes
// its own result and that `--last-failed` finds it. The specs open no browser.

const repository = path.resolve(import.meta.dir, "../..");
const playwrightTest = path.join(path.dirname(require.resolve("@playwright/test")), "index.mjs");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("a browser run's last-run file", () => {
  test("is published when the runner exits, and --last-failed reruns only what failed", async () => {
    const root = mkdtempSync(
      path.join(process.env[PARENT_TMPDIR_ENV] || tmpdir(), "ork-pw-last-run-"),
    );
    roots.push(root);
    const specs = path.join(root, "specs");
    const runsRoot = path.join(root, "runs");
    mkdirSync(specs);
    writeFileSync(path.join(specs, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(
      path.join(specs, "outcome.spec.ts"),
      `
      import { expect, test } from ${JSON.stringify(playwrightTest)};
      test("passes", () => {});
      test("fails when told to", () => {
        expect(process.env.FIXTURE_FAIL).toBeUndefined();
      });
      `,
    );
    const config = path.join(specs, "playwright.config.ts");
    writeFileSync(
      config,
      `
      import { browserRunOutputDir } from ${JSON.stringify(path.join(repository, "tests/playwright-run-output.ts"))};
      export default {
        testDir: ${JSON.stringify(specs)}, testMatch: "*.spec.ts", workers: 1, reporter: "line",
        globalSetup: ${JSON.stringify(path.join(repository, "tests/playwright-run-output-setup.ts"))},
        outputDir: browserRunOutputDir(${JSON.stringify(runsRoot)}, ${JSON.stringify(path.join(root, "review"))}),
      };
      `,
    );

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of [
      RUN_OUTPUT_ENV,
      LAST_RUN_FILE_ENV,
      "JEST_WORKER_ID",
      "BUN_TEST_WORKER_ID",
      "TEST_WORKER_INDEX",
      "CI",
      "ORKESTRATOR_REVIEW_VALIDATION",
    ])
      delete env[key];
    const run = async (args: string[], extra: NodeJS.ProcessEnv = {}) => {
      const runner = Bun.spawn(["bunx", "playwright", "test", "--config", config, ...args], {
        cwd: repository,
        env: { ...env, ...extra },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(runner.stdout).text(),
        new Response(runner.stderr).text(),
        runner.exited,
      ]);
      return { exitCode, output: `${stdout}\n${stderr}` };
    };
    const published = () =>
      JSON.parse(readFileSync(path.join(runsRoot, "last-run.json"), "utf8")) as {
        status: string;
        failedTests: string[];
      };
    const privateFiles = () =>
      readdirSync(runsRoot).filter((name) => name.startsWith(".last-run-"));

    const failed = await run([], { FIXTURE_FAIL: "1" });
    expect(failed.exitCode, failed.output).toBe(1);
    expect(published().status, failed.output).toBe("failed");
    expect(published().failedTests).toHaveLength(1);
    expect(privateFiles()).toEqual([]);

    const rerun = await run(["--last-failed"]);
    expect(rerun.exitCode, rerun.output).toBe(0);
    expect(rerun.output).toContain("1 passed");
    expect(published(), rerun.output).toEqual({ status: "passed", failedTests: [] });
    expect(privateFiles()).toEqual([]);
  }, 60_000);
});

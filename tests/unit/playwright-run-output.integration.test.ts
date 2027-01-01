import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { LAST_RUN_FILE_ENV, RUN_OUTPUT_ENV } from "../playwright-run-output";
import { PARENT_TMPDIR_ENV } from "../temp-sweep";

// Only real runners show that two overlapping runs leave each other's files
// alone. Playwright also writes its last-run file after the global teardown and
// reads it before the global setup, so the same goes for publishing it and for
// `--last-failed` finding it. The specs open no browser.

const repository = path.resolve(import.meta.dir, "../..");
const playwrightTest = path.join(path.dirname(require.resolve("@playwright/test")), "index.mjs");

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A Playwright project in a temporary folder whose config picks run folders as the real ones do. */
function project(spec: string) {
  const root = mkdtempSync(
    path.join(process.env[PARENT_TMPDIR_ENV] || tmpdir(), "ork-pw-run-output-"),
  );
  roots.push(root);
  const specs = path.join(root, "specs");
  const runsRoot = path.join(root, "runs");
  const reviewRoot = path.join(root, "review");
  mkdirSync(specs);
  writeFileSync(path.join(specs, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(path.join(specs, "outcome.spec.ts"), spec);
  const config = path.join(specs, "playwright.config.ts");
  writeFileSync(
    config,
    `
    import { browserRunOutputDir } from ${JSON.stringify(path.join(repository, "tests/playwright-run-output.ts"))};
    export default {
      testDir: ${JSON.stringify(specs)}, testMatch: "*.spec.ts", workers: 1, reporter: "line",
      globalSetup: ${JSON.stringify(path.join(repository, "tests/playwright-run-output-setup.ts"))},
      outputDir: browserRunOutputDir(${JSON.stringify(runsRoot)}, ${JSON.stringify(reviewRoot)}),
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
  return { root, runsRoot, reviewRoot, run };
}

describe.skipIf(process.platform === "win32")("a browser run's last-run file", () => {
  test("is published when the runner exits, and --last-failed reruns only what failed", async () => {
    const { runsRoot, run } = project(`
      import { expect, test } from ${JSON.stringify(playwrightTest)};
      test("passes", () => {});
      test("fails when told to", () => {
        expect(process.env.FIXTURE_FAIL).toBeUndefined();
      });
    `);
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

describe.skipIf(process.platform === "win32")("two overlapping browser runs", () => {
  test.each([
    ["a person's", ""],
    ["one review validation command's", "1"],
  ])(
    "%s runs keep their own files and results",
    async (_name, review) => {
      // The first run writes a file and waits; the second starts, fails and
      // ends meanwhile. Playwright empties a run's output folder as it starts,
      // which is what used to delete the first run's file.
      const { root, runsRoot, reviewRoot, run } = project(`
        import { existsSync, readFileSync, writeFileSync } from "node:fs";
        import { expect, test } from ${JSON.stringify(playwrightTest)};
        test("keeps its file", async ({}, testInfo) => {
          const name = process.env.FIXTURE_RUN;
          const file = testInfo.outputPath("evidence.txt");
          writeFileSync(file, name);
          if (name === "second") throw new Error("second fails by itself");
          writeFileSync(process.env.FIXTURE_READY, "");
          await expect.poll(() => existsSync(process.env.FIXTURE_RELEASE), { timeout: 25_000 }).toBe(true);
          expect(readFileSync(file, "utf8")).toBe(name);
        });
      `);
      const ready = path.join(root, "ready");
      const release = path.join(root, "release");
      const start = (name: string) =>
        run(["--timeout=30000"], {
          ORKESTRATOR_REVIEW_VALIDATION: review,
          FIXTURE_RUN: name,
          FIXTURE_READY: ready,
          FIXTURE_RELEASE: release,
        });

      let firstEnded = false;
      const first = start("first").finally(() => {
        firstEnded = true;
      });
      while (!existsSync(ready) && !firstEnded) await Bun.sleep(50);
      const second = await start("second");
      writeFileSync(release, "");
      const firstResult = await first;

      expect(firstResult.exitCode, firstResult.output).toBe(0);
      expect(firstResult.output).toContain("1 passed");
      expect(second.exitCode, second.output).toBe(1);
      expect(second.output).toContain("second fails by itself");

      const parent = review ? reviewRoot : runsRoot;
      const evidence = readdirSync(parent, { recursive: true, encoding: "utf8" })
        .filter((name) => path.basename(name) === "evidence.txt")
        .map((name) => ({
          run: name.split(path.sep)[0]!,
          text: readFileSync(path.join(parent, name), "utf8"),
        }));
      expect(evidence.map(({ text }) => text).sort()).toEqual(["first", "second"]);
      for (const { run: folder, text } of evidence) {
        // Each run's own output says where its files are.
        expect((text === "first" ? firstResult : second).output).toContain(folder);
      }
    },
    60_000,
  );
});

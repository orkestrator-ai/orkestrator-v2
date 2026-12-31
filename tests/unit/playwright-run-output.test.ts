import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FullConfig } from "@playwright/test";
import {
  KEPT_RUNS,
  LAST_RUN_FILE_ENV,
  RUN_IDLE_BEFORE_REMOVAL_MS,
  RUN_OUTPUT_ENV,
  browserRunName,
  browserRunOutputDir,
  hasExplicitOutput,
  inheritedRunOutputDir,
  pruneBrowserRuns,
  runLeftEvidence,
} from "../playwright-run-output";
import browserRunOutputSetup from "../playwright-run-output-setup";

const repository = path.resolve(import.meta.dir, "../..");
const runsRoot = path.resolve("/repo/output/playwright/runs/component");
const reviewDirectory = path.resolve("/repo/output/playwright/test-results");
const START = new Date("2026-12-31T20:41:48.123Z");
const RUNNER = 4_000_001;
const OTHER = 4_000_002;

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "ork-pw-run-output-"));
  roots.push(root);
  return root;
}

describe("browserRunOutputDir", () => {
  test("a person's run gets a folder of its own, named by start time and runner", () => {
    const env: NodeJS.ProcessEnv = {};
    const directory = browserRunOutputDir(runsRoot, reviewDirectory, {
      env,
      argv: ["node", "playwright", "test"],
      pid: RUNNER,
      ppid: 1,
      now: START,
    });
    expect(browserRunName(START, RUNNER)).toBe(`20261231-204148-${RUNNER}`);
    expect(directory).toBe(path.join(runsRoot, `20261231-204148-${RUNNER}`));
    expect(env[RUN_OUTPUT_ENV]).toBe(`${RUNNER}:${directory}`);
    // `--last-failed` keeps finding the suite's last run.
    expect(env[LAST_RUN_FILE_ENV]).toBe(path.join(runsRoot, "last-run.json"));
  });

  test("two runs started together never share a folder", () => {
    const first = browserRunOutputDir(runsRoot, reviewDirectory, {
      env: {},
      pid: RUNNER,
      ppid: 1,
      now: START,
    });
    const second = browserRunOutputDir(runsRoot, reviewDirectory, {
      env: {},
      pid: OTHER,
      ppid: 1,
      now: START,
    });
    expect(first).not.toBe(second);
    expect(path.dirname(first)).toBe(path.dirname(second));
  });

  test("the runner's workers, and a second load in the runner, reuse its folder", () => {
    const env: NodeJS.ProcessEnv = {};
    const directory = browserRunOutputDir(runsRoot, reviewDirectory, {
      env,
      pid: RUNNER,
      ppid: 1,
      now: START,
    });
    const later = new Date(START.getTime() + 5_000);
    expect(
      browserRunOutputDir(runsRoot, reviewDirectory, { env, pid: OTHER, ppid: RUNNER, now: later }),
    ).toBe(directory);
    expect(
      browserRunOutputDir(runsRoot, reviewDirectory, { env, pid: RUNNER, ppid: 1, now: later }),
    ).toBe(directory);
  });

  test("a process that only inherited the variable is a run of its own", () => {
    const env: NodeJS.ProcessEnv = {
      [RUN_OUTPUT_ENV]: `${RUNNER}:${path.join(runsRoot, browserRunName(START, RUNNER))}`,
    };
    expect(inheritedRunOutputDir(runsRoot, env, OTHER, OTHER + 1)).toBeUndefined();
    const directory = browserRunOutputDir(runsRoot, reviewDirectory, {
      env,
      pid: OTHER,
      ppid: OTHER + 1,
      now: START,
    });
    expect(directory).toBe(path.join(runsRoot, browserRunName(START, OTHER)));
    // Another suite's folder is never borrowed, even by a worker.
    expect(
      inheritedRunOutputDir(
        path.resolve("/repo/output/playwright/runs/preview"),
        env,
        OTHER,
        OTHER,
      ),
    ).toBeUndefined();
  });

  test("review validation keeps the folder it had and sets nothing", () => {
    const env: NodeJS.ProcessEnv = { ORKESTRATOR_REVIEW_VALIDATION: "1" };
    expect(browserRunOutputDir(runsRoot, reviewDirectory, { env, pid: RUNNER, now: START })).toBe(
      reviewDirectory,
    );
    expect(env).toEqual({ ORKESTRATOR_REVIEW_VALIDATION: "1" });
  });

  test("an explicit --output or last-run file keeps Playwright's own last-run file", () => {
    for (const argv of [
      ["node", "playwright", "test", "--output", "out/a"],
      ["node", "playwright", "test", "--output=out/a"],
    ]) {
      expect(hasExplicitOutput(argv)).toBe(true);
      const env: NodeJS.ProcessEnv = {};
      browserRunOutputDir(runsRoot, reviewDirectory, { env, argv, pid: RUNNER, now: START });
      expect(env[LAST_RUN_FILE_ENV]).toBeUndefined();
      // Workers still find the runner's choice and do not prune.
      expect(env[RUN_OUTPUT_ENV]).toStartWith(`${RUNNER}:`);
    }
    expect(hasExplicitOutput(["node", "playwright", "test", "--output-dir"])).toBe(false);
    const env: NodeJS.ProcessEnv = { [LAST_RUN_FILE_ENV]: "mine.json" };
    browserRunOutputDir(runsRoot, reviewDirectory, { env, argv: [], pid: RUNNER, now: START });
    expect(env[LAST_RUN_FILE_ENV]).toBe("mine.json");
  });
});

describe("pruneBrowserRuns", () => {
  const NOW = Date.parse("2027-01-02T00:00:00Z");
  const old = (NOW - RUN_IDLE_BEFORE_REMOVAL_MS - 60_000) / 1_000;

  function makeRun(root: string, index: number, pid: number, mtime = old): string {
    const name = browserRunName(new Date(Date.parse("2026-12-01T00:00:00Z") + index * 60_000), pid);
    const directory = path.join(root, name);
    mkdirSync(directory);
    writeFileSync(path.join(directory, "trace.zip"), "");
    utimesSync(directory, mtime, mtime);
    return name;
  }

  test("keeps the newest runs and removes older finished ones", () => {
    const root = tempRoot();
    const names = Array.from({ length: KEPT_RUNS + 3 }, (_, index) =>
      makeRun(root, index, 5_000_000 + index),
    );
    const removed = pruneBrowserRuns(root, path.join(root, names.at(-1)!), {
      now: NOW,
      isAlive: () => false,
    });
    expect(removed.map((target) => path.basename(target)).sort()).toEqual(names.slice(0, 3));
    expect(readdirSync(root).sort()).toEqual(names.slice(3));
  });

  test("never removes a running run, the current one, a recent one, or foreign folders", () => {
    const root = tempRoot();
    const live = makeRun(root, 0, 5_100_000);
    const recent = makeRun(root, 1, 5_100_001, NOW / 1_000 - 60);
    const current = makeRun(root, 2, 5_100_002);
    const finished = makeRun(root, 3, 5_100_003);
    mkdirSync(path.join(root, "keep-me"));
    writeFileSync(path.join(root, "last-run.json"), "{}");
    const removed = pruneBrowserRuns(root, path.join(root, current), {
      keep: 0,
      now: NOW,
      isAlive: (pid) => pid === 5_100_000,
    });
    expect(removed).toEqual([path.join(root, finished)]);
    expect(readdirSync(root).sort()).toEqual(
      [live, recent, current, "keep-me", "last-run.json"].sort(),
    );
  });

  test("a missing folder prunes nothing and does not throw", () => {
    expect(pruneBrowserRuns(path.join(tempRoot(), "absent"), "")).toEqual([]);
  });
});

describe("browserRunOutputSetup", () => {
  const saved = process.env[RUN_OUTPUT_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[RUN_OUTPUT_ENV];
    else process.env[RUN_OUTPUT_ENV] = saved;
  });

  function configWith(outputDir: string): FullConfig {
    return { projects: [{ outputDir }] } as unknown as FullConfig;
  }

  test("names the run's folder at the start, and again at the end when a test left evidence", () => {
    const root = tempRoot();
    const directory = path.join(root, browserRunName(START, process.pid));
    process.env[RUN_OUTPUT_ENV] = `${process.pid}:${directory}`;
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      const teardown = browserRunOutputSetup(configWith(directory));
      expect(log.mock.calls.flat().join("\n")).toContain(directory.split(path.sep).at(-1)!);
      expect(teardown).toBeFunction();

      log.mockClear();
      mkdirSync(directory);
      writeFileSync(path.join(directory, ".last-run.json"), "{}");
      expect(runLeftEvidence(directory)).toBe(false);
      teardown!();
      expect(log).not.toHaveBeenCalled();

      mkdirSync(path.join(directory, "Spec-a-test-mobile-chromium"));
      expect(runLeftEvidence(directory)).toBe(true);
      teardown!();
      expect(log.mock.calls.flat().join("\n")).toContain("failed tests are in");
    } finally {
      log.mockRestore();
    }
  });

  test("does nothing for an explicit --output or a run without a folder of its own", () => {
    const root = tempRoot();
    const directory = path.join(root, browserRunName(START, process.pid));
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      delete process.env[RUN_OUTPUT_ENV];
      expect(browserRunOutputSetup(configWith(directory))).toBeUndefined();
      process.env[RUN_OUTPUT_ENV] = `${process.pid}:${directory}`;
      expect(browserRunOutputSetup(configWith(path.join(root, "explicit")))).toBeUndefined();
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
});

// Load each real config in a child, so its TMPDIR, handlers and environment
// changes stay there.
describe("the browser configs", () => {
  const { JEST_WORKER_ID: _jest, BUN_TEST_WORKER_ID: _worker, ...childEnv } = process.env;
  delete childEnv[RUN_OUTPUT_ENV];
  delete childEnv[LAST_RUN_FILE_ENV];

  function outputDirOf(config: string, env: Record<string, string>) {
    const run = spawnSync(
      process.execPath,
      [
        "-e",
        `const { default: config } = await import(${JSON.stringify(path.join(repository, config))});
         process.stdout.write(JSON.stringify({ outputDir: config.outputDir, globalSetup: config.globalSetup }));`,
      ],
      { cwd: repository, env: { ...childEnv, ...env }, encoding: "utf8", timeout: 10_000 },
    );
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout) as { outputDir: string; globalSetup: string | string[] };
  }

  test.each([
    ["e2e/playwright.config.ts", "component", "output/playwright/test-results"],
    ["e2e/public-site/playwright.config.ts", "public-site", "output/playwright/public-site"],
    ["e2e/preview/playwright.preview.config.ts", "preview", "output/playwright/preview-results"],
  ])(
    "%s gives a person's run its own folder and keeps review validation's",
    (config, suite, before) => {
      const person = outputDirOf(config, { ORKESTRATOR_REVIEW_VALIDATION: "" });
      expect(path.dirname(person.outputDir)).toBe(
        path.join(repository, "output/playwright/runs", suite),
      );
      expect(path.basename(person.outputDir)).toMatch(/^\d{8}-\d{6}-\d+$/);
      expect([person.globalSetup].flat()).toContain(
        path.relative(
          path.join(repository, path.dirname(config)),
          path.join(repository, "tests/playwright-run-output-setup.ts"),
        ),
      );

      const review = outputDirOf(config, {
        ORKESTRATOR_REVIEW_VALIDATION: "1",
        ORKESTRATOR_TEST_REPORT_DIR: "",
      });
      expect(review.outputDir).toBe(path.join(repository, before));
    },
  );
});

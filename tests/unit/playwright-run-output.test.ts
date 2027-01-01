import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FullConfig } from "@playwright/test";
import {
  PUBLIC_SITE_DIST_ENV,
  publicSiteDistDirectory,
} from "../../e2e/public-site/public-site-dist";
import {
  KEPT_RUNS,
  LAST_RUN_FILE_ENV,
  RUN_IDLE_BEFORE_REMOVAL_MS,
  RUN_OUTPUT_ENV,
  SHARED_LAST_RUN_FILE,
  browserRunName,
  browserRunOutputDir,
  hasExplicitOutput,
  inheritedRunOutputDir,
  keepRunFolderFresh,
  privateLastRunFile,
  pruneBrowserRuns,
  publishLastRun,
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
    expect(browserRunName(START, RUNNER, "0a1b2c3d")).toBe(`20261231-204148-${RUNNER}-0a1b2c3d`);
    expect(path.dirname(directory)).toBe(runsRoot);
    expect(path.basename(directory)).toMatch(new RegExp(`^20261231-204148-${RUNNER}-[0-9a-f]{8}$`));
    expect(env[RUN_OUTPUT_ENV]).toBe(`${RUNNER}:${directory}`);
    // Playwright writes the last run to a file of this run's own, outside the
    // folder; it is published when the runner exits.
    expect(env[LAST_RUN_FILE_ENV]).toBe(privateLastRunFile(directory));
    expect(path.dirname(privateLastRunFile(directory))).toBe(runsRoot);
  });

  test("two runs started together never share a folder, even with one PID", () => {
    // Runners in two containers that share the checkout can have the same PID.
    for (const pid of [OTHER, RUNNER]) {
      const [first, second] = [RUNNER, pid].map((runner) =>
        browserRunOutputDir(runsRoot, reviewDirectory, {
          env: {},
          argv: [],
          pid: runner,
          ppid: 1,
          now: START,
        }),
      );
      expect(first).not.toBe(second);
      expect(path.dirname(first!)).toBe(path.dirname(second!));
    }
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
    expect(path.basename(directory)).toStartWith(`20261231-204148-${OTHER}-`);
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

  test("review validation keeps its folder, and each run in it has a subfolder", () => {
    // One validation command can start two runs, which then share its folder.
    const start = (pid: number) => {
      const env: NodeJS.ProcessEnv = { ORKESTRATOR_REVIEW_VALIDATION: "1" };
      const options = { env, argv: [], now: START };
      const directory = browserRunOutputDir(runsRoot, reviewDirectory, {
        ...options,
        pid,
        ppid: 1,
      });
      expect(path.dirname(directory)).toBe(reviewDirectory);
      // Its workers find the same folder.
      expect(
        browserRunOutputDir(runsRoot, reviewDirectory, { ...options, pid: pid + 10, ppid: pid }),
      ).toBe(directory);
      return directory;
    };
    expect(start(RUNNER)).not.toBe(start(OTHER));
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

  test("a run started inside another does not write the outer run's last-run file", () => {
    const outer = path.join(runsRoot, browserRunName(START, RUNNER));
    const inheritedEnv = () => ({
      [RUN_OUTPUT_ENV]: `${RUNNER}:${outer}`,
      [LAST_RUN_FILE_ENV]: privateLastRunFile(outer),
    });
    const options = { pid: OTHER, ppid: OTHER + 1, now: START };
    const env: NodeJS.ProcessEnv = inheritedEnv();
    const inner = browserRunOutputDir(runsRoot, reviewDirectory, { ...options, env, argv: [] });
    expect(env[LAST_RUN_FILE_ENV]).toBe(privateLastRunFile(inner));

    const explicit: NodeJS.ProcessEnv = inheritedEnv();
    browserRunOutputDir(runsRoot, reviewDirectory, {
      ...options,
      env: explicit,
      argv: ["--output=out/a"],
    });
    expect(explicit[LAST_RUN_FILE_ENV]).toBeUndefined();
  });

  test("--last-failed starts from a copy of the suite's published last run", () => {
    const root = tempRoot();
    const start = (argv: string[]) => {
      const env: NodeJS.ProcessEnv = {};
      browserRunOutputDir(root, reviewDirectory, { env, argv, pid: RUNNER, ppid: 1, now: START });
      return env[LAST_RUN_FILE_ENV]!;
    };
    // Nothing published yet: Playwright finds no file and runs every test.
    expect(existsSync(start(["--last-failed"]))).toBe(false);
    const published = JSON.stringify({ status: "failed", failedTests: ["a"] });
    writeFileSync(path.join(root, SHARED_LAST_RUN_FILE), published);
    expect(existsSync(start([]))).toBe(false);
    expect(readFileSync(start(["--last-failed"]), "utf8")).toBe(published);
  });
});

describe("publishLastRun", () => {
  const report = (failures: number) =>
    JSON.stringify({
      status: failures ? "failed" : "passed",
      failedTests: Array.from({ length: failures }, (_, index) => `test-${index}`),
    });

  test("overlapping runs publish whole reports, and the last to finish wins", () => {
    const root = tempRoot();
    const shared = path.join(root, SHARED_LAST_RUN_FILE);
    const long = path.join(root, ".last-run-long.json");
    const short = path.join(root, ".last-run-short.json");
    const failures = () =>
      (JSON.parse(readFileSync(shared, "utf8")) as { failedTests: string[] }).failedTests.length;

    writeFileSync(long, report(50));
    expect(publishLastRun(long, shared)).toBe(true);
    expect(failures()).toBe(50);
    // The second run is still writing: readers keep the complete earlier report.
    writeFileSync(short, report(1).slice(0, 10));
    expect(failures()).toBe(50);
    writeFileSync(short, report(1));
    expect(publishLastRun(short, shared)).toBe(true);
    expect(failures()).toBe(1);
    expect(readdirSync(root)).toEqual([SHARED_LAST_RUN_FILE]);
  });

  test("an incomplete or missing report leaves the published one alone", () => {
    const root = tempRoot();
    const shared = path.join(root, SHARED_LAST_RUN_FILE);
    const own = path.join(root, ".last-run-own.json");
    writeFileSync(shared, report(2));
    expect(publishLastRun(own, shared)).toBe(false);
    writeFileSync(own, report(3).slice(0, -4));
    expect(publishLastRun(own, shared)).toBe(false);
    expect(readFileSync(shared, "utf8")).toBe(report(2));
    expect(readdirSync(root)).toEqual([SHARED_LAST_RUN_FILE]);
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
    const removed = pruneBrowserRuns(root, path.join(root, names.at(-1)!), { now: NOW });
    expect(removed.map((target) => path.basename(target)).sort()).toEqual(names.slice(0, 3));
    expect(readdirSync(root).sort()).toEqual(names.slice(3));
  });

  test("a PID that comes back does not keep finished runs", () => {
    // Every run of a container can have the same PID, this process's included.
    const root = tempRoot();
    const names = Array.from({ length: KEPT_RUNS + 3 }, (_, index) =>
      makeRun(root, index, process.pid),
    );
    pruneBrowserRuns(root, path.join(root, names.at(-1)!), { now: NOW });
    expect(readdirSync(root).sort()).toEqual(names.slice(3));
  });

  test("keeps a long run whose runner it cannot see until the run has ended", () => {
    const root = tempRoot();
    const running = path.join(root, makeRun(root, 0, 5_200_000));
    const evidence = path.join(running, "Spec-a-test", "trace.zip");
    mkdirSync(path.dirname(evidence));
    writeFileSync(evidence, "");
    // The test has written only inside its own subfolder for over an hour.
    utimesSync(running, old, old);
    const newer = Array.from({ length: KEPT_RUNS }, (_, index) =>
      makeRun(root, index + 1, 5_200_001 + index),
    );
    const prune = (now: number) => pruneBrowserRuns(root, path.join(root, newer.at(-1)!), { now });

    let clock = NOW - 2 * RUN_IDLE_BEFORE_REMOVAL_MS;
    let refresh = () => {};
    let stops = 0;
    const stop = keepRunFolderFresh(running, {
      now: () => new Date(clock),
      every: (callback) => {
        refresh = callback;
        return () => {
          stops += 1;
        };
      },
    });
    clock = NOW;
    refresh();
    expect(prune(NOW)).toEqual([]);
    expect(existsSync(evidence)).toBe(true);

    stop();
    expect(stops).toBe(1);
    // Its files stay for an hour after the end, then go.
    expect(prune(NOW + RUN_IDLE_BEFORE_REMOVAL_MS)).toEqual([]);
    expect(prune(NOW + RUN_IDLE_BEFORE_REMOVAL_MS + 1_000)).toEqual([running]);
  });

  test("never removes the current run, a recent one, or foreign files", () => {
    const root = tempRoot();
    const recent = makeRun(root, 1, 5_100_001, NOW / 1_000 - 60);
    const current = makeRun(root, 2, 5_100_002);
    const finished = makeRun(root, 3, 5_100_003);
    mkdirSync(path.join(root, "keep-me"));
    writeFileSync(path.join(root, SHARED_LAST_RUN_FILE), "{}");
    utimesSync(path.join(root, SHARED_LAST_RUN_FILE), old, old);
    const removed = pruneBrowserRuns(root, path.join(root, current), { keep: 0, now: NOW });
    expect(removed).toEqual([path.join(root, finished)]);
    expect(readdirSync(root).sort()).toEqual(
      [recent, current, "keep-me", SHARED_LAST_RUN_FILE].sort(),
    );
  });

  test("removes the private last-run files that killed runs left behind", () => {
    const root = tempRoot();
    const leave = (index: number, mtime: number) => {
      const file = privateLastRunFile(
        path.join(root, browserRunName(new Date(NOW + index * 60_000), RUNNER)),
      );
      writeFileSync(file, "{}");
      utimesSync(file, mtime, mtime);
      return path.basename(file);
    };
    leave(0, old);
    const recent = leave(1, NOW / 1_000 - 60);
    pruneBrowserRuns(root, "", { now: NOW });
    expect(readdirSync(root)).toEqual([recent]);
  });

  test("a missing folder prunes nothing and does not throw", () => {
    expect(pruneBrowserRuns(path.join(tempRoot(), "absent"), "")).toEqual([]);
  });
});

describe("browserRunOutputSetup", () => {
  const saved = process.env[RUN_OUTPUT_ENV];
  // No last-run file belongs to these folders, so no exit listener is added
  // here; playwright-run-output.integration.test.ts covers publishing.
  afterEach(() => {
    if (saved === undefined) delete process.env[RUN_OUTPUT_ENV];
    else process.env[RUN_OUTPUT_ENV] = saved;
  });

  function configWith(outputDir: string): FullConfig {
    return { projects: [{ outputDir }] } as unknown as FullConfig;
  }

  test("names the run's folder at the start, and again at the end when a test left files", () => {
    const root = tempRoot();
    const directory = path.join(root, browserRunName(START, process.pid));
    process.env[RUN_OUTPUT_ENV] = `${process.pid}:${directory}`;
    const log = spyOn(console, "log").mockImplementation(() => {});
    let teardown: (() => void) | undefined;
    try {
      teardown = browserRunOutputSetup(configWith(directory));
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
      const closing = log.mock.calls.flat().join("\n");
      expect(closing).toContain(path.basename(directory));
      // Passing tests leave screenshots too.
      expect(closing).not.toContain("failed");
    } finally {
      // Also stops the refresh timer when an assertion failed before it did.
      teardown?.();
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
  delete childEnv[PUBLIC_SITE_DIST_ENV];

  function load(config: string, env: Record<string, string>) {
    const run = spawnSync(
      process.execPath,
      [
        "-e",
        `const { default: config } = await import(${JSON.stringify(path.join(repository, config))});
         process.stdout.write(JSON.stringify({ outputDir: config.outputDir, globalSetup: config.globalSetup,
           serverCommand: config.webServer?.command }));`,
      ],
      { cwd: repository, env: { ...childEnv, ...env }, encoding: "utf8", timeout: 10_000 },
    );
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout) as {
      outputDir: string;
      globalSetup: string | string[];
      serverCommand?: string;
    };
  }

  test.each([
    ["e2e/playwright.config.ts", "component", "output/playwright/test-results"],
    ["e2e/public-site/playwright.config.ts", "public-site", "output/playwright/public-site"],
    ["e2e/preview/playwright.preview.config.ts", "preview", "output/playwright/preview-results"],
  ])(
    "%s gives each run its own folder, inside review validation's folder there",
    (config, suite, before) => {
      const person = load(config, { ORKESTRATOR_REVIEW_VALIDATION: "" });
      expect(path.dirname(person.outputDir)).toBe(
        path.join(repository, "output/playwright/runs", suite),
      );
      expect(path.basename(person.outputDir)).toMatch(/^\d{8}-\d{6}-\d+-[0-9a-f]{8}$/);
      // Resolved, because the configs write forward slashes on every platform.
      const configDirectory = path.join(repository, path.dirname(config));
      expect(
        [person.globalSetup].flat().map((setup) => path.resolve(configDirectory, setup)),
      ).toContain(path.join(repository, "tests/playwright-run-output-setup.ts"));

      const review = load(config, {
        ORKESTRATOR_REVIEW_VALIDATION: "1",
        ORKESTRATOR_TEST_REPORT_DIR: "",
      });
      expect(path.dirname(review.outputDir)).toBe(path.join(repository, before));
      expect(path.basename(review.outputDir)).toMatch(/^\d{8}-\d{6}-\d+-[0-9a-f]{8}$/);
    },
  );

  test("review validation gives each component command a folder of its own", () => {
    const commandFolderFor = (reports: string) =>
      path.dirname(
        load("e2e/playwright.config.ts", {
          ORKESTRATOR_REVIEW_VALIDATION: "1",
          ORKESTRATOR_TEST_REPORT_DIR: path.resolve("/reports/run-1", reports),
        }).outputDir,
      );
    const reviewRuns = path.join(repository, "output/playwright/review-validation/run-1");
    expect(commandFolderFor("validation-01.reports")).toBe(path.join(reviewRuns, "validation-01"));
    expect(commandFolderFor("validation-02.reports")).toBe(path.join(reviewRuns, "validation-02"));
  });

  test("each public-site run builds and serves a site folder of its own", () => {
    const siteOf = (review: string) => {
      const { serverCommand } = load("e2e/public-site/playwright.config.ts", {
        ORKESTRATOR_REVIEW_VALIDATION: review,
      });
      const built = /--outDir "([^"]+)"/.exec(serverCommand!)?.[1];
      expect(/--dist "([^"]+)"/.exec(serverCommand!)?.[1]).toBe(built!);
      return built!;
    };
    const sites = [siteOf(""), siteOf(""), siteOf("1")];
    expect(new Set(sites).size).toBe(3);
  });
});

describe("publicSiteDistDirectory", () => {
  test("a run's workers inspect the folder its runner builds, and no other run does", () => {
    const env: NodeJS.ProcessEnv = {};
    const built = publicSiteDistDirectory(env, RUNNER, 1);
    expect(publicSiteDistDirectory(env, RUNNER, 1)).toBe(built);
    expect(publicSiteDistDirectory({ ...env }, OTHER, RUNNER)).toBe(built);
    expect(publicSiteDistDirectory({ ...env }, OTHER, OTHER + 1)).not.toBe(built);
    // Two containers can give their runners the same PID.
    expect(publicSiteDistDirectory({}, RUNNER, 1)).not.toBe(built);
  });
});

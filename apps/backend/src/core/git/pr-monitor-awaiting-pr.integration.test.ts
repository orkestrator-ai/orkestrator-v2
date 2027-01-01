/**
 * A build pipeline whose PR step stopped leaves an environment without a pull
 * request. Somebody else may open it later, so the monitor keeps looking.
 * Real storage and command registry, a fake `gh` on PATH, and a manual clock.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import { PR_MONITOR_CHANGED_EVENT } from "@orkestrator/protocol/pr-monitor";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { eventSink } from "../backend-emit.js";
import { BackendRuntime } from "../backend-runtime.js";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { EnvironmentLifecycleTaskTracker } from "../environments/lifecycle-tasks.js";
import { buildPipelineRecord } from "../merge-decisions/merge-test-support.js";
import { commit, git } from "../merge-decisions/git-test-support.js";
import { ManualTime } from "../recurring/test-support.js";
import { StorageService } from "../storage/service.js";

const PR_URL = "https://github.com/acme/repo/pull/7";
const OPEN_PR = JSON.stringify([
  {
    url: PR_URL,
    state: "OPEN",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isDraft: false,
    baseRefName: "main",
    isCrossRepository: false,
    updatedAt: "2026-12-06T10:00:00Z",
  },
]);
/** What GitHub lists for a pull request of the same branch that merged, at `headRefOid`. */
const mergedPr = (headRefOid: string, url = PR_URL) =>
  JSON.stringify([
    {
      url,
      state: "MERGED",
      mergeable: "UNKNOWN",
      mergeStateStatus: "UNKNOWN",
      isDraft: false,
      headRefOid,
      baseRefName: "main",
      isCrossRepository: false,
      updatedAt: "2026-11-06T10:00:00Z",
    },
  ]);
const MINUTE = 60_000;

/** The PR step stopped: nothing opened a pull request. */
const STOPPED: Partial<BuildPipeline> = {
  phase: "failed",
  failureContext: { phase: "creating-pr", kind: "stage-transition" },
  error: "No pull request was found.",
};

let root: string;
let storage: StorageService;
let runtime: BackendRuntime;
let context: CommandContext;
let time: ManualTime;
let events: Array<{ event: string; payload: unknown }>;
const savedPath = process.env.PATH;
const savedAnswer = process.env.FAKE_GH_DIR;

const invoke = (command: string, args: Record<string, unknown> = {}) =>
  createCommandRegistry().get(command)!(args, context);
const environment = () => storage.getEnvironment("env-1");
const calls = async () =>
  (await fs.readFile(path.join(root, "gh.log"), "utf8").catch(() => ""))
    .split("\n")
    .filter((line) => line.startsWith("pr list")).length;
/** What GitHub lists for the branch, or `null` while `gh` is signed out. */
const gitHubAnswers = (listing: string | null) =>
  listing === null
    ? fs.rm(path.join(root, "listing"), { force: true })
    : fs.writeFile(path.join(root, "listing"), listing);

async function until(condition: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Lets the clock pass until `gh` was asked `count` times more, and that check ended. */
async function checksRun(count: number, within: number): Promise<void> {
  const wanted = (await calls()) + count;
  const idle = () => runtime.prMonitor.service.snapshot().every((entry) => !entry.checkInProgress);
  for (let passed = 0; passed < within && (await calls()) < wanted; passed += MINUTE) {
    await time.advance(MINUTE);
    await until(idle, "the check to end");
  }
  expect(await calls()).toBe(wanted);
}

const save = (change: Partial<BuildPipeline>) => {
  const record = buildPipelineRecord(change);
  return storage.saveBuildPipeline(record.id, "project", "env-1", 1, record);
};

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-awaiting-pr-"));
  await fs.mkdir(path.join(root, "bin"));
  await fs.mkdir(path.join(root, "worktree"));
  await fs.writeFile(
    path.join(root, "bin", "gh"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_DIR/gh.log"
if [ ! -f "$FAKE_GH_DIR/listing" ]; then
  echo 'To get started with GitHub CLI, please run:  gh auth login' >&2
  exit 4
fi
cat "$FAKE_GH_DIR/listing"
`,
    { mode: 0o755 },
  );
  process.env.PATH = `${path.join(root, "bin")}${path.delimiter}${savedPath ?? ""}`;
  process.env.FAKE_GH_DIR = root;
  storage = new StorageService(path.join(root, "data"));
  await storage.init();
  await storage.addEnvironment({
    id: "env-1",
    projectId: "project",
    name: "Environment",
    branch: "feature",
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: new Date(0).toISOString(),
    networkAccessMode: "restricted",
    order: 0,
    environmentType: "local",
    worktreePath: path.join(root, "worktree"),
    setupScriptsComplete: true,
  });
  time = new ManualTime(1_000_000);
  events = [];
  runtime = new BackendRuntime({
    emit: (event, payload) => context.emit(event, payload),
    prMonitor: {
      timing: {
        schedule: (callback, delayMs) => time.setTimeout(callback, delayMs),
        cancel: (timer) => time.clear(timer),
        monotonicNow: time.now,
        random: () => 0,
      },
    },
  });
  context = {
    storage,
    emit: eventSink((event: string, payload: unknown) => events.push({ event, payload })),
    appRoot: "",
    resourceRoot: "",
    toolchainBinDir: "",
    environmentLifecycleTasks: new EnvironmentLifecycleTaskTracker(),
    runtime,
  } as CommandContext;
  await gitHubAnswers("[]");
});

afterEach(async () => {
  runtime.shutdown();
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedAnswer === undefined) delete process.env.FAKE_GH_DIR;
  else process.env.FAKE_GH_DIR = savedAnswer;
  await fs.rm(root, { recursive: true, force: true });
});

let logs: ReturnType<typeof captureLogs>;
beforeEach(() => void (logs = captureLogs()));
afterEach(() => logs.restore());

describe("after the PR step of a build pipeline stopped", () => {
  test("a pull request an agent opens in the environment is recorded", async () => {
    for (const change of [STOPPED, { phase: "paused", pausedFromPhase: "creating-pr" } as const]) {
      await save(change);
      await storage.updateEnvironment("env-1", { prUrl: null, prState: null });
      await gitHubAnswers(OPEN_PR);
      await invoke("pr_monitor_probe_environment", { environmentId: "env-1" });
      await time.advance(0);
      await until(async () => (await calls()) > 0, "the probe");
      await until(
        async () => (await environment())?.prUrl === PR_URL,
        "the environment to show the pull request",
      );
      expect(await environment()).toMatchObject({ prState: "open", prBaseBranch: "main" });
      runtime.prMonitor.service.untrack("env-1");
    }
  });

  test("one a person opens is found without an agent, a window or a restart", async () => {
    await save(STOPPED);
    await runtime.prMonitor.sync(context);
    await checksRun(2, 5 * MINUTE);
    expect(await environment()).toMatchObject({ prUrl: null });
    await gitHubAnswers(OPEN_PR);
    await checksRun(1, 2 * MINUTE);
    await until(async () => (await environment())?.prUrl === PR_URL, "the pull request");
    expect(events.some((item) => item.event === PR_MONITOR_CHANGED_EVENT)).toBe(true);
  });

  test("the search starts when the step stops, and ends when it runs again", async () => {
    await save({ phase: "creating-pr" });
    await runtime.prMonitor.buildPipelinesChanged(context);
    expect(runtime.prMonitor.service.trackedIds()).toEqual([]);
    await save(STOPPED);
    await runtime.prMonitor.buildPipelinesChanged(context);
    expect(runtime.prMonitor.service.observationPolicy("env-1")).toBe("awaiting-pr");
    await save({ phase: "creating-pr" });
    await runtime.prMonitor.buildPipelinesChanged(context);
    expect(runtime.prMonitor.service.trackedIds()).toEqual([]);
  });

  test("an earlier pull request of the same branch is not taken for this build's", async () => {
    const worktree = path.join(root, "worktree");
    git(worktree, "init", "-q", "-b", "feature");
    commit(worktree, { "a.txt": "a\n" });
    await save(STOPPED);
    await gitHubAnswers(mergedPr("b".repeat(40), "https://github.com/acme/repo/pull/3"));
    await runtime.prMonitor.sync(context);
    await checksRun(2, 5 * MINUTE);
    expect(await environment()).toMatchObject({ prUrl: null, prState: null });
    expect(runtime.prMonitor.service.observationPolicy("env-1")).toBe("awaiting-pr");
    // The search goes on, so the one this build is waiting for is still found.
    await gitHubAnswers(OPEN_PR);
    await checksRun(1, 2 * MINUTE);
    await until(async () => (await environment())?.prUrl === PR_URL, "the pull request");
    expect(await environment()).toMatchObject({ prState: "open" });
  });

  test("one that merged with the checkout's own commit is this build's", async () => {
    const worktree = path.join(root, "worktree");
    git(worktree, "init", "-q", "-b", "feature");
    commit(worktree, { "a.txt": "a\n" });
    await save(STOPPED);
    await gitHubAnswers(mergedPr(git(worktree, "rev-parse", "HEAD")));
    await runtime.prMonitor.sync(context);
    await checksRun(1, 2 * MINUTE);
    await until(async () => (await environment())?.prState === "merged", "the merge");
    expect(await environment()).toMatchObject({ prUrl: PR_URL });
  });

  test("while the step runs it records its own pull request", async () => {
    await save({ phase: "creating-pr" });
    await gitHubAnswers(OPEN_PR);
    await invoke("pr_monitor_probe_environment", { environmentId: "env-1" });
    await time.advance(0);
    await until(() => runtime.prMonitor.service.trackedIds().length === 0, "the probe to end");
    expect(await calls()).toBe(1);
    expect(await environment()).toMatchObject({ prUrl: null });
  });

  test("a renewed GitHub sign-in is used by the next check", async () => {
    await save(STOPPED);
    await gitHubAnswers(null);
    await runtime.prMonitor.sync(context);
    await checksRun(6, 40 * MINUTE);
    expect(await environment()).toMatchObject({ prUrl: null });
    await gitHubAnswers(OPEN_PR);
    // However often it failed before, the next check is minutes away.
    await checksRun(1, 7 * MINUTE);
    await until(async () => (await environment())?.prUrl === PR_URL, "the pull request");
  });
});

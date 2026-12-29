/**
 * Review validation worker: one whose process is there but does nothing. Each
 * test freezes the worker it started itself, by the process id in that worker's
 * own state, and old age is written into the state instead of waited for.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createHostTestScheduler } from "@orkestrator/protocol/node/host-test-scheduler";
import {
  REVIEW_VALIDATION_WORKER_LOST,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { processIsAlive, readLostWorkerNote, workerIdentity } from "./validation-worker-ends.js";
import {
  cleanupReviewValidationFixtures,
  command,
  control,
  cooperativeFixture,
  fixture,
  observeUntil,
} from "./validation-worker-test-support.js";

setDefaultTimeout(60_000);
const runtimeRequire = createRequire(import.meta.url);
const frozen = new Set<number>();
afterEach(async () => {
  for (const pid of frozen) {
    try {
      process.kill(pid, "SIGCONT");
    } catch {}
  }
  frozen.clear();
  await cleanupReviewValidationFixtures();
});

const SHORT_WAIT = { ORKESTRATOR_VALIDATION_STOP_WAIT_MS: "1000" };
/** Says which process it is, and then runs until it is ended. */
const ENDLESS = "echo $$ > .orkestrator/endless; while :; do sleep 0.05; done";

const directoryOf = (root: string, run: ReviewValidationRun) =>
  path.join(root, ".orkestrator", "review-artifacts", run.id);
const stateOf = (root: string, run: ReviewValidationRun) =>
  JSON.parse(readFileSync(path.join(directoryOf(root, run), "state.json"), "utf8")) as {
    pid: number;
    identity: string | null;
    heartbeat: number;
    run: ReviewValidationRun;
  };
const isRunning = (pid: number) => processIsAlive(runtimeRequire, pid);

async function until(condition: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out");
    await Bun.sleep(20);
  }
}

/** The process id a command of this run wrote down. */
async function processIn(root: string, name: string): Promise<number> {
  const file = path.join(root, ".orkestrator", name);
  await until(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
  const pid = Number(readFileSync(file, "utf8"));
  expect(isRunning(pid)).toBe(true);
  return pid;
}

/** Starts a run whose first command never ends, and freezes its worker. */
async function frozenRun(commands = [command("endless", ENDLESS, { timeoutMs: 60_000 })]) {
  const { root, run } = await fixture(commands);
  await control(root, run);
  const running = await processIn(root, "endless");
  const { pid, identity } = stateOf(root, run);
  expect(workerIdentity(runtimeRequire, pid)).toBe(identity);
  frozen.add(pid);
  process.kill(pid, "SIGSTOP");
  /** Makes the worker silent for this long. */
  const silentFor = (ms: number) =>
    writeFileSync(
      path.join(directoryOf(root, run), "state.json"),
      JSON.stringify({ ...stateOf(root, run), heartbeat: Date.now() - ms }),
    );
  return { root, run, pid, silentFor, running };
}

test("one that hangs says since when, and that its process is still there", async () => {
  const { root, run, silentFor } = await frozenRun();
  silentFor(40_000);
  const { heartbeat } = stateOf(root, run);
  const error = await control(root, run, "status").catch((reason: Error) => reason);
  expect((error as Error).message).toStartWith(REVIEW_VALIDATION_WORKER_LOST);
  expect(readLostWorkerNote((error as Error).message)).toEqual({
    since: new Date(heartbeat).toISOString(),
    processEnded: false,
  });
});

test("stopping the run ends a worker that hangs, and the command it had running", async () => {
  const { root, run, pid, running } = await frozenRun([
    command("endless", ENDLESS, { timeoutMs: 60_000 }),
    command("after", "printf no > after", { dependsOn: ["endless"] }),
  ]);
  const cancelled = await control(root, run, "cancel", SHORT_WAIT);
  expect(cancelled.status).toBe("cancelled");
  expect(isRunning(pid)).toBe(false);
  expect(isRunning(running)).toBe(false);
  expect(existsSync(path.join(root, "after"))).toBe(false);
  // The workspace is free for the next run.
  expect(existsSync(path.join(root, ".orkestrator/review-artifacts/.validation-lock"))).toBe(false);
});

test("stopping one command works as well, and says which one was stopped", async () => {
  const { root, run, pid, running } = await frozenRun();
  const stopped = await control(root, run, "stop-command", SHORT_WAIT, "endless");
  expect(stopped).toMatchObject({
    status: "cancelled",
    error: "The validation worker did not answer and was ended",
    results: [{ id: "endless", status: "incomplete" }],
  });
  expect(stopped.results[0]!.limitation).toStartWith("Stopped by the user");
  expect(isRunning(pid)).toBe(false);
  expect(isRunning(running)).toBe(false);
});

test("a worker that is only slow to answer is not ended", async () => {
  const { root, run, pid } = await frozenRun();
  const stopping = control(root, run, "cancel", { ORKESTRATOR_VALIDATION_STOP_WAIT_MS: "8000" });
  await until(() => existsSync(path.join(directoryOf(root, run), "cancel")));
  process.kill(pid, "SIGCONT");
  const cancelled = await stopping;
  // It obeyed and said so itself.
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.error ?? "").not.toContain("uncertain");
  expect(existsSync(path.join(directoryOf(root, run), "fenced"))).toBe(false);
});

/** Takes the proof that this process is the worker off its record. */
function unproven(root: string, run: ReviewValidationRun, more: object = {}) {
  writeFileSync(
    path.join(directoryOf(root, run), "state.json"),
    JSON.stringify({ ...stateOf(root, run), identity: null, ...more }),
  );
}

test("a process that may not be the worker is never signalled, and the stop works all the same", async () => {
  const { root, run, pid, running } = await frozenRun();
  unproven(root, run);
  // The mark ends the command, and the worker as soon as it wakes.
  expect((await control(root, run, "cancel", SHORT_WAIT)).status).toBe("cancelled");
  expect(isRunning(running)).toBe(false);
  expect(isRunning(pid)).toBe(true);
  process.kill(pid, "SIGCONT");
  await until(() => !isRunning(pid));
  expect(stateOf(root, run).run.status).toBe("cancelled");
});

test("one from before the mark that cannot be proven either keeps its run", async () => {
  const { root, run, pid } = await frozenRun();
  unproven(root, run, { fenced: undefined });
  await expect(control(root, run, "cancel", SHORT_WAIT)).rejects.toThrow(
    "Validation control failed",
  );
  expect(isRunning(pid)).toBe(true);
  expect(stateOf(root, run).run.status).toBe("running");
});

test("one that wakes after its work was given away does nothing more", async () => {
  const { root, run, pid, running } = await frozenRun([
    command("endless", ENDLESS, { timeoutMs: 60_000 }),
    command("after", "printf no > after", { dependsOn: ["endless"] }),
  ]);
  const given = JSON.stringify({ ...stateOf(root, run), given: "away" });
  writeFileSync(path.join(directoryOf(root, run), "state.json"), given);
  writeFileSync(path.join(directoryOf(root, run), "fenced"), "");
  process.kill(pid, "SIGCONT");
  await until(() => !isRunning(pid) && !isRunning(running));
  expect(existsSync(path.join(root, "after"))).toBe(false);
  expect(readFileSync(path.join(directoryOf(root, run), "state.json"), "utf8")).toBe(given);
});

test("a command whose worker was replaced while its shell started never begins", async () => {
  const { root, run } = await fixture([command("late", "printf no > late")]);
  await mkdir(directoryOf(root, run), { recursive: true });
  // The login scripts take a while, and the mark appears meanwhile.
  await writeFile(
    path.join(root, ".bash_profile"),
    `echo $$ > ${JSON.stringify(path.join(root, ".orkestrator/shell"))}\n` +
      `until [ -e ${JSON.stringify(path.join(directoryOf(root, run), "fenced"))} ]; do sleep 0.02; done\n`,
  );
  await control(root, run, "start", { HOME: root });
  const shell = await processIn(root, "shell");
  const { pid } = stateOf(root, run);
  frozen.add(pid);
  process.kill(pid, "SIGSTOP");
  writeFileSync(path.join(directoryOf(root, run), "fenced"), "");
  await until(() => !isRunning(shell));
  expect(existsSync(path.join(root, "late"))).toBe(false);
});

test("a failed group of a Test step does not wait for the machine to run the others", async () => {
  const scripts = {
    "groups.ts": `import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const group = (name, workers, status) => admission.run({ name, command: "unused", args: [], workers }, async () => ({ status }));
const results = await Promise.all([group("small", 1, 1), group("large", 8, 0)]);
admission.close(); process.exitCode = results.some(result => result.status !== 0) ? 1 : 0;
`,
  };
  const { root, run } = await cooperativeFixture(
    [command("groups", "bun groups.ts", { weight: 2, timeoutMs: 60_000 })],
    scripts,
  );
  Object.assign(run, { id: `change-tests-${crypto.randomUUID()}` });
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
    workers: 8,
    memoryMiB: 16_384,
  });
  // One slot stays free: enough for the small group, never for the large one.
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 7, memoryMiB: 1 });
  try {
    await control(root, run, "start", { ORKESTRATOR_TEST_FAILURE_WAIT_MS: "300" });
    const ended = await observeUntil(
      root,
      run,
      (next) => !["planned", "running"].includes(next.status),
      20_000,
    );
    expect(ended.results[0]).toMatchObject({ status: "failed" });
    expect(ended.results[0]!.limitation).toContain("the machine had no room for them");
    expect(ended.results[0]!.limitation).toContain("another one failed");
    expect(await readFile(path.join(root, ended.results[0]!.stdoutPath!), "utf8")).toContain(
      "small",
    );
  } finally {
    scheduler.release(blocker);
    scheduler.close();
  }
});

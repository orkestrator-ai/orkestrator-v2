// Review validation worker: overlap, resources, cancellation, stop, timeouts and watchdogs, and artifact evidence.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdir, writeFile, readFile, chmod, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { getPriority } from "node:os";
import path from "node:path";
import {
  newReviewValidationRun,
  isReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { parseReviewValidationPlan } from "@orkestrator/protocol/review-validation-plan";
import { WORKLOAD_NICE } from "../process-priority.js";
import { verifyValidationArtifacts } from "./validation-artifacts.js";
import type { Environment } from "../models.js";
import { REVIEW_VALIDATION_WORKER } from "./validation-worker.js";
import { validationPreparation } from "./validation-service.js";
import { parseReviewPreparationValidation } from "../commands/review.js";
import {
  fixture,
  control,
  uncheckedControl,
  observeUntil,
  completed,
  cooperativeFixture,
  command,
  cleanupReviewValidationFixtures,
} from "./validation-worker-test-support.js";

// Every test here spawns a real validation worker plus a Bun control process
// per start, status or cancel, and its own observation bounds run to 12 s. The
// 5 s Bun default is shorter than those bounds, so a loaded host timed tests
// out mid-run; afterEach then cancelled the live run and the still-running
// body reported "cancelled" (case 0745) or the test simply timed out (0302).
setDefaultTimeout(30_000);
afterEach(cleanupReviewValidationFixtures);

test("independent commands overlap, output stays in artifacts, and reconnect does not redispatch", async () => {
  const { root, run } = await fixture([
    command(
      "first",
      "touch .orkestrator/first; for i in {1..100}; do [ -f .orkestrator/second ] && break; sleep 0.02; done; test -f .orkestrator/second && printf 'first output'",
    ),
    command(
      "second",
      "touch .orkestrator/second; for i in {1..100}; do [ -f .orkestrator/first ] && break; sleep 0.02; done; test -f .orkestrator/first && printf 'second output'",
    ),
  ]);
  // Concurrent launch acknowledgements can race; the external claim owns dispatch.
  await Promise.all([control(root, run), control(root, run)]);
  const result = await completed(root, run);
  expect(result.status).toBe("completed");
  expect(result.results.map((r) => r.status)).toEqual(["passed", "passed"]);
  expect(JSON.stringify(result)).not.toContain('first output"');
  expect(await readFile(path.join(root, result.results[0]!.stdoutPath!), "utf8")).toBe(
    "first output",
  );
  const restored = await control(root, run);
  expect(restored).toEqual(result);
  expect(result.results[0]!.stdoutSha256).toHaveLength(64);
});

test("a command that ends in a bare wait finishes once its own background jobs do", async () => {
  // The shell's watchdog is a background job too, and never ends by itself.
  const { root, run } = await fixture([
    command("overlap", "(sleep 0.2; printf background) & printf foreground; wait", {
      timeoutMs: 8_000,
    }),
  ]);
  const result = await completed(root, run);
  expect(result.results[0]!.status).toBe("passed");
  expect(await readFile(path.join(root, result.results[0]!.stdoutPath!), "utf8")).toBe(
    "foregroundbackground",
  );
});

test.if(process.platform !== "win32")(
  "commands run at the workload priority; the supervisor does not",
  async () => {
    const { root, run } = await fixture([
      command(
        "priority",
        'ps -o ni= -p $$ > .orkestrator/nice; ps -o ni= -p "$PPID" > .orkestrator/worker-nice',
      ),
    ]);
    const result = await completed(root, run);
    expect(result.results[0]!.status).toBe("passed");
    const baseline = getPriority();
    const nice = Number(await readFile(path.join(root, ".orkestrator/nice"), "utf8"));
    const workerNice = Number(await readFile(path.join(root, ".orkestrator/worker-nice"), "utf8"));
    expect(nice).toBeGreaterThanOrEqual(Math.max(baseline, WORKLOAD_NICE));
    expect(workerNice).toBe(baseline);
  },
);

test("shared resources serialize; failed dependencies skip while independent checks finish", async () => {
  const { root, run } = await fixture([
    command(
      "build",
      "mkdir .orkestrator/exclusive; sleep 0.15; rmdir .orkestrator/exclusive; exit 7",
      { resources: ["dist"] },
    ),
    command("other", "mkdir .orkestrator/exclusive; rmdir .orkestrator/exclusive", {
      resources: ["dist"],
    }),
    command("dependent", "exit 0", { dependsOn: ["build"] }),
  ]);
  const result = await completed(root, run);
  expect(result.results.map((r) => r.status)).toEqual(["failed", "passed", "skipped"]);
  expect(result.results[0]!.exitCode).toBe(7);
  expect(result.results[2]!.stdoutPath).toBeNull();
});

test("a failed prerequisite skips a changed-scope chain through a general command without failing the run", async () => {
  // Changed-scope commands are visited first, so "browser" is seen before the
  // "browser-setup" it waits on is skipped in the same scheduling pass.
  const { root, run } = await fixture([
    command("unit", "exit 2", { scope: "changed" }),
    command("browser-setup", "exit 0", { dependsOn: ["unit"] }),
    command("browser", "exit 0", { scope: "changed", dependsOn: ["browser-setup"] }),
  ]);
  const result = await completed(root, run);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe("completed");
  expect(result.results.map((r) => r.status)).toEqual(["failed", "skipped", "skipped"]);
  expect(result.results[2]!.limitation).toBe("A prerequisite did not pass");
});

test("a prerequisite stopped before the first pass skips its changed-scope dependant without failing the run", async () => {
  const { root, run } = await fixture([
    command("setup", "touch .orkestrator/setup-ran"),
    command("browser", "touch .orkestrator/browser-ran", {
      scope: "changed",
      dependsOn: ["setup"],
    }),
  ]);
  // Hold the workspace lock, as another validation would, so the stop reaches
  // the worker before it schedules anything. The first pass then visits
  // "browser" before it settles "setup", with nothing running.
  const artifacts = path.join(root, ".orkestrator", "review-artifacts");
  const lock = path.join(artifacts, ".validation-lock");
  await mkdir(lock, { recursive: true });
  await control(root, run);
  await observeUntil(root, run, (next) => next.queueReason !== undefined, 5_000);
  const stopping = control(root, run, "stop-command", {}, "setup");
  try {
    const tombstone = path.join(artifacts, run.id, "cancel-command-setup");
    const heartbeats = new Set<number>();
    const deadline = Date.now() + 10_000;
    // The worker reads stop requests just before each heartbeat it writes. The
    // first value seen may predate the request and the second may have been in
    // progress, so the third proves the request was read.
    while (heartbeats.size < 3 && Date.now() < deadline) {
      if (existsSync(tombstone)) {
        const state = await readFile(path.join(artifacts, run.id, "state.json"), "utf8");
        heartbeats.add((JSON.parse(state) as { heartbeat: number }).heartbeat);
      }
      await Bun.sleep(20);
    }
    expect(heartbeats.size).toBe(3);
  } finally {
    await rm(lock, { recursive: true, force: true });
    await stopping;
  }
  const result = await completed(root, run);
  expect(result.error).toBeUndefined();
  expect(result.status).toBe("completed");
  expect(result.results.map((r) => [r.status, r.limitation])).toEqual([
    ["incomplete", "Stopped by the user before it started; validation is incomplete"],
    ["skipped", "A prerequisite did not pass"],
  ]);
  expect(existsSync(path.join(root, ".orkestrator", "setup-ran"))).toBe(false);
  expect(existsSync(path.join(root, ".orkestrator", "browser-ran"))).toBe(false);
});

test("a pass that settles nothing fails the run instead of waiting forever", async () => {
  // Plan parsing refuses a cycle, so the worker's guard is reachable only
  // through a plan that skipped it. Nothing else may read the run as valid.
  const { root, run } = await fixture([
    command("independent", "exit 0"),
    command("left", "touch .orkestrator/left-ran", { dependsOn: ["right"] }),
    command("right", "touch .orkestrator/right-ran", { dependsOn: ["left"] }),
  ]);
  expect(isReviewValidationRun(run)).toBe(false);
  let result = await uncheckedControl(root, run);
  const deadline = Date.now() + 12_000;
  while (["planned", "running"].includes(result.status) && Date.now() < deadline) {
    await Bun.sleep(50);
    result = await uncheckedControl(root, run, "status");
  }
  expect(result.status).toBe("failed");
  expect(result.error).toBe("Validation dependencies could not be scheduled");
  // The check that could run keeps its evidence; the cycle never starts.
  expect(result.results.map((r) => r.status)).toEqual(["passed", "pending", "pending"]);
  expect(existsSync(path.join(root, ".orkestrator", "left-ran"))).toBe(false);
  expect(existsSync(path.join(root, ".orkestrator", "right-ran"))).toBe(false);
});

test("cancellation terminates children and a cancelled launch cannot start commands", async () => {
  const { root, run } = await fixture([
    command("slow", "sleep 10; touch .orkestrator/unexpected", { weight: 2 }),
    // Several commands may run at once, so only a dependency keeps this one waiting.
    command("never-after-slow", "touch .orkestrator/unexpected-after-slow", {
      dependsOn: ["slow"],
    }),
  ]);
  await control(root, run);
  const runningDeadline = Date.now() + 3_000;
  let running = await control(root, run, "status");
  while (running.results[0]!.status !== "running" && Date.now() < runningDeadline) {
    await Bun.sleep(20);
    running = await control(root, run, "status");
  }
  expect(running.results[0]!.status).toBe("running");
  const cancelled = await control(root, run, "cancel");
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.results[1]).toMatchObject({
    status: "incomplete",
    exitCode: null,
    limitation: "Validation was cancelled before this command started",
  });
  expect(
    parseReviewPreparationValidation(
      validationPreparation(cancelled, { allowCancelled: true }).validation,
      cancelled.id,
    )[1]!.status,
  ).toBe("incomplete");
  expect((await control(root, run)).status).toBe("cancelled");
  expect(existsSync(path.join(root, ".orkestrator", "review-artifacts", ".validation-lock"))).toBe(
    false,
  );
  // The child was killed mid-flight, so it never reached its trailing command.
  expect(existsSync(path.join(root, ".orkestrator", "unexpected"))).toBe(false);
  expect(existsSync(path.join(root, ".orkestrator", "unexpected-after-slow"))).toBe(false);
  const early = await fixture([command("never", "touch .orkestrator/unexpected")]);
  await control(early.root, early.run, "cancel");
  const earlyDone = await completed(early.root, early.run);
  expect(earlyDone.status).toBe("cancelled");
  expect(earlyDone.results[0]).toMatchObject({
    status: "incomplete",
    exitCode: null,
    stdoutPath: null,
    stderrPath: null,
    limitation: "Validation was cancelled before this command started",
  });
  expect(
    parseReviewPreparationValidation(
      validationPreparation(earlyDone, { allowCancelled: true }).validation,
      earlyDone.id,
    )[0],
  ).toMatchObject({ status: "incomplete", exitCode: null });
  // A cancelled launch must not start the command that was never dispatched.
  expect(existsSync(path.join(early.root, ".orkestrator", "unexpected"))).toBe(false);
});

test("stopping one command keeps its partial output and lets the rest of the run finish", async () => {
  const { root, run } = await fixture([
    command("slow", "printf 'partial output'; sleep 10; touch .orkestrator/slow-finished", {
      resources: ["workspace:exclusive"],
      timeoutMs: 60_000,
    }),
    command("after-slow", "touch .orkestrator/after-slow", { dependsOn: ["slow"] }),
    command("blocked", "touch .orkestrator/blocked-ran", { resources: ["workspace:exclusive"] }),
    command("independent", "printf independent"),
  ]);
  await control(root, run);
  // "running" comes before the command's shell has started, so wait for its output.
  await observeUntil(
    root,
    run,
    (next) => next.results[0]!.status === "running" && next.results[0]!.lastOutputAt !== undefined,
    5_000,
  );
  await observeUntil(root, run, (next) => next.results[3]!.status === "passed", 3_000);

  // The command waiting behind the slow one is skipped before it starts.
  const skipped = await control(root, run, "stop-command", {}, "blocked");
  expect(skipped.results[2]).toMatchObject({
    status: "incomplete",
    stdoutPath: null,
    limitation: "Stopped by the user before it started; validation is incomplete",
  });
  expect(skipped.results[0]!.status).toBe("running");

  const stopped = await control(root, run, "stop-command", {}, "slow");
  expect(stopped.results[0]).toMatchObject({
    status: "incomplete",
    limitation: "Stopped by the user before it completed; validation is incomplete",
  });
  const final = await completed(root, run);
  expect(final.status).toBe("completed");
  expect(final.results.map((result) => result.status)).toEqual([
    "incomplete",
    "skipped",
    "incomplete",
    "passed",
  ]);
  expect(await readFile(path.join(root, final.results[0]!.stdoutPath!), "utf8")).toBe(
    "partial output",
  );
  expect(existsSync(path.join(root, ".orkestrator", "slow-finished"))).toBe(false);
  expect(existsSync(path.join(root, ".orkestrator", "after-slow"))).toBe(false);
  expect(existsSync(path.join(root, ".orkestrator", "blocked-ran"))).toBe(false);
  const evidence = parseReviewPreparationValidation(
    validationPreparation(final).validation,
    final.id,
  );
  expect(evidence.map((entry) => entry.status)).toEqual([
    "incomplete",
    "skipped",
    "incomplete",
    "passed",
  ]);

  // A settled command is left alone; unknown commands are rejected.
  expect(await control(root, run, "stop-command", {}, "independent")).toEqual(final);
  await expect(control(root, run, "stop-command", {}, "missing")).rejects.toThrow(
    "Validation control failed",
  );
});

test("stopping a running cooperative command preserves incomplete evidence", async () => {
  const { root, run } = await cooperativeFixture(
    [
      command("cooperative", "bun cooperative.ts", { timeoutMs: 30_000 }),
      command("dependent", "touch .orkestrator/dependent-ran", { dependsOn: ["cooperative"] }),
      command("independent", "printf independent"),
    ],
    {
      "cooperative.ts": `const fs = require("node:fs");
const publish = () => fs.writeFileSync(process.env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE, JSON.stringify({ version: 1, state: "running", heartbeat: Date.now(), executionMs: 0, queuedMs: 0 }));
publish(); const heartbeat = setInterval(publish, 100);
console.log("partial cooperative output");
await Bun.sleep(20_000);
clearInterval(heartbeat);`,
    },
  );
  await control(root, run);
  // The worker marks a command running before its child has started. Wait for
  // captured output before stopping it so this tests partial-artifact retention.
  await observeUntil(
    root,
    run,
    (next) => next.results[0]?.status === "running" && next.results[0].lastOutputAt !== undefined,
    5_000,
  );
  const stopped = await control(root, run, "stop-command", {}, "cooperative");
  expect(stopped.results[0]).toMatchObject({ status: "incomplete" });
  const done = await completed(root, run);
  expect(done.results.map((result) => result.status)).toEqual(["incomplete", "skipped", "passed"]);
  expect(done.results[0]!.limitation).toContain("Stopped by the user");
  expect(await readFile(path.join(root, done.results[0]!.stdoutPath!), "utf8")).toContain(
    "partial cooperative output",
  );
  expect(existsSync(path.join(root, ".orkestrator/dependent-ran"))).toBe(false);
});

test("a covered command can be stopped while its covering command runs", async () => {
  // The covering command runs until the test releases it after the stop, so
  // the stop always lands while it is running. The wait is bounded, and an
  // unreleased gate fails the command.
  const release = ".orkestrator/covering-release";
  const covering = `i=0; while [ ! -e ${release} ] && [ $i -lt 600 ]; do sleep 0.05; i=$((i+1)); done; test -e ${release}`;
  const { root, run } = await fixture([
    command("covered", "touch .orkestrator/covered-ran"),
    command("covering", covering),
  ]);
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({
      version: 1,
      cooperativeCommands: [],
      commandProfiles: { [covering]: { covers: ["touch .orkestrator/covered-ran"] } },
    }),
  );
  await control(root, run);
  await observeUntil(root, run, (next) => next.results[1]?.status === "running", 3_000);
  const stopped = await control(root, run, "stop-command", {}, "covered");
  expect(stopped.results[0]).toMatchObject({
    status: "incomplete",
    limitation: "Stopped by the user before it started; validation is incomplete",
  });
  await mkdir(path.join(root, ".orkestrator"), { recursive: true });
  await writeFile(path.join(root, release), "");
  const done = await completed(root, run);
  expect(done.results.map((result) => result.status)).toEqual(["incomplete", "passed"]);
  expect(existsSync(path.join(root, ".orkestrator/covered-ran"))).toBe(false);
});

test("timeout and output overflow become incomplete evidence, never assertion failures", async () => {
  const { root, run } = await fixture([
    command("timeout", "sleep 20", { timeoutMs: 1000 }),
    command("overflow", "head -c 34000000 /dev/zero"),
  ]);
  const result = await completed(root, run);
  expect(result.results.map((r) => r.status)).toEqual(["incomplete", "incomplete"]);
  expect(result.results[0]!.limitation).toContain("timed out");
  expect(result.results[1]!.limitation).toContain("incomplete");
  expect(result.results[1]!.stdoutBytes).toBe(32 * 1024 * 1024);
});

const watchdogEnv = { ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS: "1000" };
/**
 * For commands that go on printing. On a busy host each round takes longer.
 * Counted rounds then ran into the fixture's 5 s limit (0302), and a second
 * without a print would be real silence. So they print for a time that outlasts
 * the watchdog, however few rounds fit in, without that limit, and the silence
 * has to last nearly three rounds. A round is longer than the watchdog's look
 * every 0.5 s, so some looks find no new output and only the time of the last
 * one keeps the command alive.
 */
const patientEnv = { ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS: "2000" };
const printing = (id: string, target = "") =>
  command(
    id,
    `end=$((SECONDS+4)); rounds=0; while [ $SECONDS -lt $end ]; do printf progress${target}; rounds=$((rounds+1)); sleep 0.7; done; printf $rounds > .orkestrator/rounds-${id}`,
    { timeoutMs: 60_000 },
  );
/** What it printed, by its own count. */
const printedBytes = async (root: string, id: string) =>
  "progress".length *
  Number(await readFile(path.join(root, ".orkestrator", `rounds-${id}`), "utf8"));

async function watchdogFixture(commands: Parameters<typeof fixture>[0], loginDelaySeconds = 1.5) {
  const { root, run } = await fixture(commands);
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({
      version: 1,
      cooperativeCommands: [],
      commandProfiles: Object.fromEntries(
        run.plan.commands.map(({ command }) => [command, { noProgressTimeoutMs: 5000 }]),
      ),
    }),
  );
  if (!loginDelaySeconds) return { root, run, env: watchdogEnv };
  // Reproduce a slow login shell without spending the command's silence
  // budget. Only delay the worker's shell, never Git or nested commands: the
  // marker is unset as the delay starts, so nothing the shell runs inherits
  // it. The marker, not `$0`, identifies that shell: macOS /bin/bash 3.2 (what
  // a login shell's path_helper PATH resolves `bash` to) has not yet bound
  // `$0` to the worker's name when it reads BASH_ENV, so a `$0` check silently
  // skipped the delay there. The sentinel proves the delay really ran.
  await mkdir(path.join(root, ".orkestrator"), { recursive: true });
  const startup = path.join(root, ".orkestrator", "startup");
  const loginStarted = path.join(root, ".orkestrator", "login-started");
  await writeFile(
    startup,
    [
      "if [[ -n ${ORKESTRATOR_TEST_SLOW_LOGIN-} ]]; then",
      "  unset ORKESTRATOR_TEST_SLOW_LOGIN",
      `  : > ${JSON.stringify(loginStarted)}`,
      `  sleep ${loginDelaySeconds}`,
      "fi",
      "",
    ].join("\n"),
  );
  const env = { ...watchdogEnv, BASH_ENV: startup, ORKESTRATOR_TEST_SLOW_LOGIN: "1" };
  return { root, run, env, loginStarted };
}

test("a ready foreground service is stopped by the no-output watchdog before its absolute timeout", async () => {
  const { root, run, env, loginStarted } = await watchdogFixture([
    command("stuck", "printf ready; sleep 60", { timeoutMs: 60000 }),
    command("silent", "sleep 60", { timeoutMs: 60000 }),
  ]);
  await control(root, run, "start", env);
  const result = await completed(root, run);
  for (const service of result.results) {
    expect(service.status).toBe("incomplete");
    expect(service.limitation).toContain("no output for 1000ms");
    expect(service.durationMs).toBeLessThan(10000);
  }
  expect(result.results[0]!.stdoutBytes).toBe(5);
  expect(result.results[0]!.lastOutputAt).toBeDefined();
  expect((await control(root, run, "status")).results[0]!.lastOutputAt).toBe(
    result.results[0]!.lastOutputAt,
  );
  expect(result.results[1]!.lastOutputAt).toBeUndefined();
  expect(existsSync(loginStarted!)).toBe(true);
});

test("stdout and stderr progress reset the ordinary command watchdog", async () => {
  // Each command outlasts the silence window using just one stream.
  const { root, run, env, loginStarted } = await watchdogFixture([
    printing("stdout"),
    printing("stderr", " >&2"),
  ]);
  await control(root, run, "start", { ...env, ...patientEnv });
  const result = await completed(root, run);
  for (const progress of result.results) {
    expect(progress).toMatchObject({ status: "passed", limitation: null });
    expect(progress.lastOutputAt).toBeDefined();
  }
  expect(result.results[0]!.stdoutBytes).toBe(await printedBytes(root, "stdout"));
  expect(result.results[1]!.stderrBytes).toBe(await printedBytes(root, "stderr"));
  expect(existsSync(loginStarted!)).toBe(true);
});

test("the watchdog drains pending progress after a busy worker misses a silence window", async () => {
  const { root, run, env } = await watchdogFixture([printing("busy", " >&2")], 0);
  // Stall the first eligible timer callback while the real child keeps
  // writing. Record the injection so a missing stall cannot pass the test.
  const busyWorker = REVIEW_VALIDATION_WORKER.replace(
    "if (performance.now() - lastOutputAt >= noProgressMs)",
    `if (result.lastOutputAt && !globalThis.stalled) {
      globalThis.stalled = true;
      Bun.sleepSync(2200);
      fs.writeFileSync(path.join(directory, "stalled"), "");
    }
    $&`,
  );
  await control(root, run, "start", { ...env, ...patientEnv }, undefined, busyWorker);
  const result = await completed(root, run);
  expect(existsSync(path.join(root, ".orkestrator", "review-artifacts", run.id, "stalled"))).toBe(
    true,
  );
  expect(result.results[0]).toMatchObject({ status: "passed", limitation: null });
  expect(result.results[0]!.stderrBytes).toBe(await printedBytes(root, "busy"));
});

test("a login shell that never reaches the command is stopped by the absolute timeout, not the watchdog", async () => {
  // The silence clock arms only once the shell reaches eval, so a hung login
  // script outlasts the 1s silence window and is caught by the deadline.
  const { root, run, env, loginStarted } = await watchdogFixture(
    [command("hung-login", "touch .orkestrator/hung-login-ran", { timeoutMs: 3000 })],
    30,
  );
  await control(root, run, "start", env);
  const result = await completed(root, run);
  expect(result.results[0]).toMatchObject({ status: "incomplete", exitCode: null });
  expect(result.results[0]!.limitation).toContain("timed out");
  expect(result.results[0]!.limitation).not.toContain("no output");
  expect(result.results[0]!.durationMs).toBeGreaterThanOrEqual(3000);
  expect(result.results[0]!.durationMs).toBeLessThan(15000);
  expect(existsSync(path.join(root, ".orkestrator", "hung-login-ran"))).toBe(false);
  // The login delay ran, so the deadline (not a skipped startup file) decided.
  expect(existsSync(loginStarted!)).toBe(true);
});

test("a watched command whose timing file cannot be created is incomplete and never runs", async () => {
  const { root, run, env } = await watchdogFixture(
    [command("blocked", "touch .orkestrator/blocked-ran")],
    0,
  );
  // A directory where the timing file belongs makes its creation fail.
  const artifactDirectory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  await mkdir(path.join(artifactDirectory, "cpu-0.txt"), { recursive: true });
  // POSIX mode is where a redirection error on ':' exits 1 before the fallback.
  await control(root, run, "start", { ...env, POSIXLY_CORRECT: "1" });
  const result = await completed(root, run);
  expect(result.results[0]).toMatchObject({ status: "incomplete", exitCode: 75 });
  expect(result.results[0]!.limitation).toContain("infrastructure unavailability (exit 75)");
  expect(existsSync(path.join(root, ".orkestrator", "blocked-ran"))).toBe(false);
  expect(
    parseReviewPreparationValidation(validationPreparation(result).validation, result.id)[0]!
      .status,
  ).toBe("incomplete");
});

test("a healthy quiet command runs until its declared timeout without an opted-in watchdog", async () => {
  const { root, run } = await fixture([command("quiet", "sleep 1.2", { timeoutMs: 5000 })]);
  await control(root, run, "start", { ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS: "1000" });
  const result = await completed(root, run);
  expect(result.results[0]).toMatchObject({ status: "passed", exitCode: 0, limitation: null });
  expect(result.results[0]!.durationMs).toBeGreaterThanOrEqual(1000);
});

test("artifact verification rejects a same-size log replacement", async () => {
  const { root, run } = await fixture([command("check", "printf hello")]);
  const result = await completed(root, run);
  const environment = { environmentType: "local", worktreePath: root } as Environment;
  const runner = async () => "";
  expect(await verifyValidationArtifacts(environment, runner, result.results)).toEqual({
    artifacts: 2,
    bytes: 5,
  });
  const artifact = path.join(root, result.results[0]!.stdoutPath!);
  await chmod(artifact, 0o600);
  await writeFile(artifact, "other");
  await expect(verifyValidationArtifacts(environment, runner, result.results)).rejects.toThrow(
    "SHA-256 changed",
  );
});

test("container artifact verification hashes at the source and reports sizes", async () => {
  const environment = { environmentType: "containerized" } as Environment;
  const digest = "a".repeat(64);
  const entries = [
    { stdoutPath: "out.log", stderrPath: null, stdoutSha256: digest },
    { stdoutPath: null, stderrPath: "err.log", stderrSha256: digest },
  ];
  const calls: string[][] = [];
  const sizes: Record<string, string> = {
    "/workspace/out.log": "12\n",
    "/workspace/err.log": "30",
  };
  const runner = async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    const target = args.at(-1)!;
    if (command === "realpath") return `${target}\n`;
    if (command === "stat") return sizes[target]!;
    return `${digest}  ${target}\n`;
  };
  expect(await verifyValidationArtifacts(environment, runner, entries)).toEqual({
    artifacts: 2,
    bytes: 42,
  });
  expect(calls.map((call) => call[0])).toEqual([
    "realpath",
    "stat",
    "sha256sum",
    "realpath",
    "stat",
    "sha256sum",
  ]);
  // The validation worker's per-stream bound holds in containers too.
  sizes["/workspace/out.log"] = String(32 * 1024 * 1024 + 1);
  await expect(verifyValidationArtifacts(environment, runner, entries)).rejects.toThrow(
    "exceeds its limit",
  );
});

test("plans reject cycles, escaped directories, and excessive transport size", () => {
  const plan = { headRef: "1".repeat(40), commands: [command("a", "true")], limitations: [] };
  expect(parseReviewValidationPlan(plan)).toEqual(plan);
  expect(() =>
    parseReviewValidationPlan({ ...plan, commands: [command("a", "true", { dependsOn: ["a"] })] }),
  ).toThrow();
  expect(() =>
    parseReviewValidationPlan({ ...plan, commands: [command("a", "true", { cwd: "../other" })] }),
  ).toThrow();
  expect(() =>
    parseReviewValidationPlan({
      ...plan,
      commands: Array.from({ length: 32 }, (_, i) => command(`a${i}`, "x".repeat(8000))),
    }),
  ).toThrow();
});

test("temporary infrastructure exit codes are not reported as assertion failures", async () => {
  const { root, run } = await fixture([command("unavailable", "exit 75")]);
  const done = await completed(root, run);
  expect(done.results[0]).toMatchObject({ status: "incomplete", exitCode: 75 });
  expect(
    parseReviewPreparationValidation(validationPreparation(done).validation, done.id)[0]!.status,
  ).toBe("incomplete");
});

test("incomplete unstarted commands remain incomplete in sealed preparation evidence", () => {
  const run = newReviewValidationRun("review-validation-incomplete", {
    headRef: "a".repeat(40),
    commands: [command("check", "true")],
    limitations: [],
  });
  run.status = "completed";
  Object.assign(run.results[0]!, {
    status: "incomplete",
    limitation: "Capacity wait expired; command did not run",
  });
  expect(isReviewValidationRun(run)).toBe(true);
  const evidence = parseReviewPreparationValidation(validationPreparation(run).validation, run.id);
  expect(evidence[0]).toMatchObject({
    status: "incomplete",
    exitCode: null,
    stdoutPath: null,
    stderrPath: null,
  });
});

test("a failed second artifact open becomes a metadata-only incomplete result", async () => {
  const { root, run } = await fixture([command("check", "printf hello")]);
  const artifactDirectory = path.join(root, ".orkestrator", "review-artifacts", run.id);
  await mkdir(artifactDirectory, { recursive: true });
  await writeFile(path.join(artifactDirectory, "validation-01.stderr.txt"), "pre-existing\n");
  const done = await completed(root, run);
  expect(done.status).toBe("completed");
  expect(done.results[0]).toMatchObject({
    status: "incomplete",
    stdoutPath: null,
    stderrPath: null,
  });
  expect(done.results[0]!.limitation).toBeTruthy();
  // The one-sided pair must remain parseable preparation evidence.
  const evidence = parseReviewPreparationValidation(
    validationPreparation(done).validation,
    done.id,
  );
  expect(evidence[0]).toMatchObject({ status: "incomplete", stdoutPath: null, stderrPath: null });
});

// Review validation worker: host and local queueing, reconnect, queue deadlines and queued cancellation.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { newReviewValidationRun } from "@orkestrator/protocol/review-workflow";
import {
  createHostTestScheduler,
  HOST_TEST_SCHEDULER_SOURCE,
  VALIDATION_RUN_NOW_MS,
  VALIDATION_RUN_NOW_SUFFIX,
} from "@orkestrator/protocol/node/host-test-scheduler";
import { validationPreparation } from "./validation-service.js";
import { parseReviewPreparationValidation } from "../commands/review.js";
import { tmpdir } from "node:os";
import {
  fixtures,
  fixture,
  control,
  observeUntil,
  completed,
  waitUntilQueued,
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

test("waiting for a shared workspace resource is reported as queue time with its reason", async () => {
  const { root, run } = await fixture([
    command("build", "sleep 1", { resources: ["dist"] }),
    command("check", "exit 0", { resources: ["dist"] }),
  ]);
  await control(root, run, "start");
  const waiting = await observeUntil(
    root,
    run,
    (next) => next.results[0]?.status === "running" && next.results[1]?.status === "queued",
    5000,
  );
  expect(waiting.results[1]!.queueReason).toContain("Waiting for build");
  const done = await completed(root, run);
  expect(done.results.map((r) => r.status)).toEqual(["passed", "passed"]);
  expect(done.results[1]!.queuedMs).toBeGreaterThan(700);
  expect(done.results[1]!.queueReason).toBeUndefined();
});

test("Run overrides shared workspace resources and rejects a pending dependent", async () => {
  const { root, run } = await fixture([
    command("build", "while [ ! -f .orkestrator/release-build ]; do sleep 0.05; done", {
      resources: ["dist"],
      timeoutMs: 20_000,
    }),
    command("check", "until [ -f .orkestrator/release-build ]; do sleep 0.05; done", {
      resources: ["dist"],
      timeoutMs: 20_000,
    }),
    command("after-check", "exit 0", { dependsOn: ["check"] }),
  ]);
  await control(root, run, "start");
  await observeUntil(
    root,
    run,
    (next) => next.results[0]?.status === "running" && next.results[1]?.status === "queued",
    5000,
  );
  const started = await control(root, run, "run-now", {}, "check");
  expect(started.results.map((result) => result.status)).toEqual(["running", "running", "pending"]);
  expect(started.results[1]!.queueReason).toBeUndefined();
  await expect(control(root, run, "run-now", {}, "after-check")).rejects.toThrow(
    "once the command is waiting for capacity",
  );
  const marker = path.join(
    root,
    ".orkestrator/review-artifacts",
    run.id,
    "scheduler-2.json" + VALIDATION_RUN_NOW_SUFFIX,
  );
  expect(await Bun.file(marker).exists()).toBe(false);
  await writeFile(path.join(root, ".orkestrator", "release-build"), "");
  const done = await completed(root, run);
  expect(done.results.map((r) => r.status)).toEqual(["passed", "passed", "passed"]);
  // A settled command is left alone; unknown commands are rejected.
  expect(await control(root, run, "run-now", {}, "check")).toEqual(done);
  await expect(control(root, run, "run-now", {}, "missing")).rejects.toThrow(
    "Validation control failed",
  );
});

// The change's own tests run before the suites, so their result exists even
// when an unrelated suite stalls or the host runs out of capacity.
test("a changed-scope command is admitted ahead of earlier general commands", async () => {
  const { root, run } = await fixture([
    command("suite", "sleep 0.5", { resources: ["dist"], scope: "general" }),
    // A different command line: an identical one would be covered by the first.
    command("changed", "sleep 0.4", { resources: ["dist"], scope: "changed" }),
  ]);
  await control(root, run, "start");
  const first = await observeUntil(
    root,
    run,
    (next) => next.results.some((result) => result.status === "running"),
    5000,
  );
  expect(first.results[1]!.status).toBe("running");
  // Its queued state reaches disk with the next heartbeat; either way it has not started.
  expect(["pending", "queued"]).toContain(first.results[0]!.status);
  expect(first.results[0]!.startedAt).toBeUndefined();
  const done = await completed(root, run);
  expect(done.results.map((result) => result.status)).toEqual(["passed", "passed"]);
  expect(Date.parse(done.results[1]!.startedAt!)).toBeLessThan(
    Date.parse(done.results[0]!.startedAt!),
  );
});

test("waiting for the local command budget reports queue time and clears its reason on start", async () => {
  const gate = (name: string) => `until [ -f .orkestrator/release-${name} ]; do sleep 0.02; done`;
  const { root, run, git } = await fixture([
    command("first", gate("first"), { weight: 2, timeoutMs: 10000 }),
    command("second", gate("second"), { weight: 2, timeoutMs: 10000 }),
    command("third", gate("third"), { timeoutMs: 10000 }),
  ]);
  // Leave host capacity spare so the third command is waiting only on this
  // review's local budget, not on an admission ticket or shared resource.
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({
      version: 1,
      cooperativeCommands: [],
      commandProfiles: Object.fromEntries(
        run.plan.commands.map((entry) => [entry.command, { workers: 2, memoryMiB: 64 }]),
      ),
    }),
  );
  git("add", ".");
  git("commit", "-m", "bounded host reservations");
  run.plan.headRef = git("rev-parse", "HEAD");
  await control(root, run, "start");
  const waiting = await observeUntil(
    root,
    run,
    (next) =>
      next.results[0]?.status === "running" &&
      next.results[1]?.status === "running" &&
      next.results[2]?.status === "queued" &&
      next.results[2].queuedMs! >= 100,
    5000,
  );
  expect(waiting.results[2]!.queueReason).toBe("Waiting for this review's local command budget");
  expect(waiting.results[2]!.startedAt).toBeUndefined();
  await control(root, run, "run-now", {}, "third");
  const running = await observeUntil(
    root,
    run,
    (next) => next.results[2]?.status === "running",
    5000,
  );
  expect(running.results.slice(0, 2).map((result) => result.status)).toEqual([
    "running",
    "running",
  ]);
  expect(running.results[2]!.queuedMs).toBeGreaterThanOrEqual(waiting.results[2]!.queuedMs!);
  expect(running.results[2]!.queueReason).toBeUndefined();
  await Promise.all(
    ["first", "second", "third"].map((name) =>
      writeFile(path.join(root, `.orkestrator/release-${name}`), "release"),
    ),
  );
  const done = await completed(root, run);
  expect(done.results.map((result) => result.status)).toEqual(["passed", "passed", "passed"]);
  expect(done.results[2]!.queueReason).toBeUndefined();
}, 15000);

test.each(["local", "host"])(
  "Run overrides a cooperative %s resource wait",
  async (queue) => {
    const { root, run, git } = await cooperativeFixture(
      [
        command("build", "until [ -f .orkestrator/release-local ]; do sleep 0.02; done", {
          resources: ["dist"],
          timeoutMs: 10000,
        }),
        command("check", "bun cooperative.ts", {
          resources: ["dist", "host:cooperative-gate"],
          timeoutMs: 1000,
        }),
      ],
      {
        "cooperative.ts": `import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const result = await admission.run({ name: "fixture", command: "unused", args: [], workers: 1 }, async () => ({ status: 0 }));
admission.close(); process.exitCode = result.status ?? 1;`,
      },
    );
    // The build must fit beside the external blocker even on a small-memory
    // host; only the cooperative command should wait on that blocker.
    await writeFile(
      path.join(root, ".orkestrator-test-scheduler.json"),
      JSON.stringify({
        version: 1,
        cooperativeCommands: ["bun cooperative.ts"],
        commandProfiles: {
          [run.plan.commands[0]!.command]: { workers: 1, memoryMiB: 64 },
        },
      }),
    );
    git("add", ".");
    git("commit", "-m", "bounded build reservation");
    run.plan.headRef = git("rev-parse", "HEAD");
    const scheduler = createHostTestScheduler({
      directory: path.join(root, ".orkestrator", "scheduler"),
      workers: 8,
      memoryMiB: 8192,
    });
    const blocker = scheduler.enqueue({
      owner: "b".repeat(64),
      workers: 1,
      memoryMiB: 1,
      resources: scheduler.resources(scheduler.owner(root), ["host:cooperative-gate"]),
    });
    try {
      await control(root, run, "start");
      const localWait = await observeUntil(
        root,
        run,
        (next) =>
          next.results[0]?.status === "running" &&
          next.results[1]?.status === "queued" &&
          next.results[1].queueReason?.includes("Waiting for build") === true &&
          next.results[1].queuedMs! >= 100,
        5000,
      );
      if (queue === "local") {
        await control(root, run, "run-now", {}, "check");
        await observeUntil(
          root,
          run,
          (next) => next.results[0]?.status === "running" && next.results[1]?.status === "passed",
          5000,
        );
        expect(scheduler.poll(blocker).state).toBe("running");
        await writeFile(path.join(root, ".orkestrator/release-local"), "release");
        await completed(root, run);
        return;
      }
      await writeFile(path.join(root, ".orkestrator/release-local"), "release");
      const hostWait = await observeUntil(
        root,
        run,
        (next) =>
          next.results[0]?.status === "passed" &&
          next.results[1]?.status === "queued" &&
          next.results[1].queueReason?.includes("exclusive resource") === true &&
          next.results[1].queuedMs! >= localWait.results[1]!.queuedMs! + 100,
        5000,
      );
      expect(hostWait.results[1]!.durationMs).toBe(0);
      await control(root, run, "run-now", {}, "check");
      const done = await completed(root, run);
      expect(scheduler.poll(blocker).state).toBe("running");
      const projection = JSON.parse(
        await readFile(
          path.join(root, ".orkestrator/review-artifacts", run.id, "scheduler-1.json"),
          "utf8",
        ),
      ) as { queuedMs: number; executionMs: number };
      expect(done.results.map((result) => result.status)).toEqual(["passed", "passed"]);
      expect(projection.queuedMs).toBeGreaterThan(0);
      expect(done.results[1]!.queuedMs).toBeGreaterThanOrEqual(
        localWait.results[1]!.queuedMs! + projection.queuedMs,
      );
      expect(done.results[1]!.durationMs).toBe(projection.executionMs);
      expect(done.results[1]!.durationMs).toBeLessThan(done.results[1]!.queuedMs!);
      expect(done.results[1]!.queueReason).toBeUndefined();
    } finally {
      scheduler.release(blocker);
      scheduler.close();
    }
  },
  15000,
);

test("one Run click in the local queue still forces a slow cooperative suite's first group", async () => {
  const { root, run, git } = await cooperativeFixture(
    [
      command("build", "until [ -f .orkestrator/release-local ]; do sleep 0.02; done", {
        resources: ["dist"],
        timeoutMs: 20000,
      }),
      command("check", "bun cooperative.ts", {
        resources: ["dist", "host:cooperative-gate"],
        timeoutMs: 20000,
      }),
    ],
    {
      // Setup (shell, toolchain, a guard stage) outlasts a queue-wait Run
      // request before the suite's first host admission.
      "cooperative.ts": `import { createTestAdmission } from __MODULE__;
await Bun.sleep(${VALIDATION_RUN_NOW_MS + 1000});
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const result = await admission.run({ name: "fixture", command: "unused", args: [], workers: 1 }, async () => ({ status: 0 }));
admission.close(); process.exitCode = result.status ?? 1;`,
    },
  );
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({
      version: 1,
      cooperativeCommands: ["bun cooperative.ts"],
      commandProfiles: {
        [run.plan.commands[0]!.command]: { workers: 1, memoryMiB: 64 },
      },
    }),
  );
  git("add", ".");
  git("commit", "-m", "bounded build reservation");
  run.plan.headRef = git("rev-parse", "HEAD");
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
    workers: 8,
    memoryMiB: 8192,
  });
  const blocker = scheduler.enqueue({
    owner: "b".repeat(64),
    workers: 1,
    memoryMiB: 1,
    resources: scheduler.resources(scheduler.owner(root), ["host:cooperative-gate"]),
  });
  try {
    await control(root, run, "start");
    await observeUntil(
      root,
      run,
      (next) =>
        next.results[0]?.status === "running" &&
        next.results[1]?.status === "queued" &&
        next.results[1].queueReason?.includes("Waiting for build") === true,
      5000,
    );
    await control(root, run, "run-now", {}, "check");
    const passed = await observeUntil(
      root,
      run,
      (next) => next.results[1]?.status === "passed",
      VALIDATION_RUN_NOW_MS + 8000,
    );
    // It never went back to waiting, and needed no second click.
    expect(passed.results[0]!.status).toBe("running");
    expect(scheduler.poll(blocker).state).toBe("running");
    await writeFile(path.join(root, ".orkestrator/release-local"), "release");
    expect((await completed(root, run)).results.map((result) => result.status)).toEqual([
      "passed",
      "passed",
    ]);
  } finally {
    scheduler.release(blocker);
    scheduler.close();
  }
}, 30000);

test.each(["current", "legacy"] as const)(
  "Run through the worker handles a %s cooperative admission channel",
  async (protocol) => {
    const { root, run } = await cooperativeFixture([command("check", "bun cooperative.ts")], {
      "cooperative.ts":
        protocol === "current"
          ? `import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const result = await admission.run({ name: "fixture", command: "unused", args: [], workers: 1 }, async () => ({ status: 0 }));
admission.close(); process.exitCode = result.status ?? 1;`
          : `const fs = require("node:fs");
const channel = process.env.ORKESTRATOR_VALIDATION_SCHEDULER_STATE;
const scheduler = (${HOST_TEST_SCHEDULER_SOURCE})();
const ticket = scheduler.enqueue({ owner: scheduler.owner(import.meta.dir), workers: 1, memoryMiB: 1 });
const publish = (state, queueReason) => {
  fs.writeFileSync(channel + ".tmp", JSON.stringify({
    version: 1, timing: "wall", state, queueReason,
    heartbeat: Date.now(), queuedMs: 0, executionMs: 0,
  }));
  fs.renameSync(channel + ".tmp", channel);
};
try {
  while (true) {
    const reservation = scheduler.poll(ticket);
    if (reservation.state === "running") break;
    publish("queued", reservation.queueReason);
    await Bun.sleep(50);
  }
  publish("completed");
} finally { scheduler.release(ticket); scheduler.close(); }`,
    });
    const scheduler = createHostTestScheduler({
      directory: path.join(root, ".orkestrator", "scheduler"),
      workers: 2,
      memoryMiB: 2048,
    });
    const holder = scheduler.enqueue({ owner: "b".repeat(64), ...scheduler.capacity() });
    try {
      await control(root, run, "start");
      await observeUntil(
        root,
        run,
        (next) => next.results[0]?.queueReason?.includes("worker slots") === true,
        5000,
      );
      if (protocol === "current") {
        await control(root, run, "run-now", {}, "check");
        expect((await completed(root, run)).results[0]!.status).toBe("passed");
        expect(scheduler.poll(holder).state).toBe("running");
      } else {
        await expect(control(root, run, "run-now", {}, "check")).rejects.toThrow(
          "This validation runner does not support Run",
        );
        expect((await control(root, run, "status")).results[0]!.status).toBe("queued");
        scheduler.release(holder);
        expect((await completed(root, run)).results[0]!.status).toBe("passed");
      }
    } finally {
      scheduler.release(holder);
      scheduler.close();
    }
  },
);

test("host queue survives reconnect, excludes wait from timeout, and cancels without running", async () => {
  const { root, run } = await fixture([command("check", "printf admitted", { timeoutMs: 1000 })]);
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
  });
  const capacity = scheduler.capacity();
  const ticket = scheduler.enqueue({
    owner: scheduler.owner(root),
    workers: capacity.workers,
    memoryMiB: capacity.memoryMiB,
  });
  try {
    await control(root, run);
    await waitUntilQueued(root, run);
    await Bun.sleep(1050);
    const waiting = await control(root, run, "status");
    expect(waiting.results[0]!.status).toBe("queued");
    expect(waiting.results[0]!.startedAt).toBeUndefined();
    expect(waiting.results[0]!.stdoutPath).toBeNull();
    scheduler.release(ticket);
    const done = await completed(root, run);
    expect(done.results[0]!.status).toBe("passed");
    expect(done.results[0]!.queuedMs).toBeGreaterThan(1000);
    expect(done.results[0]!.durationMs).toBeLessThan(1000);
  } finally {
    scheduler.release(ticket);
    scheduler.close();
  }
});

test("run now admits a command waiting for host capacity while the host stays busy", async () => {
  const { root, run } = await fixture([command("check", "printf admitted")]);
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
  });
  const capacity = scheduler.capacity();
  const ticket = scheduler.enqueue({
    owner: scheduler.owner(root),
    workers: capacity.workers,
    memoryMiB: capacity.memoryMiB,
  });
  try {
    await control(root, run);
    await waitUntilQueued(root, run);
    await control(root, run, "run-now", {}, "check");
    const done = await completed(root, run);
    expect(done.results[0]!.status).toBe("passed");
    expect(done.results[0]!.queueReason).toBeUndefined();
    // The blocking reservation was never released.
    expect(scheduler.poll(ticket).state).toBe("running");
  } finally {
    scheduler.release(ticket);
    scheduler.close();
  }
});

test("worktree drift during host admission still runs and records the changed files", async () => {
  const { root, run } = await fixture([command("check", "touch .orkestrator/should-not-run")]);
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
  });
  const capacity = scheduler.capacity();
  const ticket = scheduler.enqueue({
    owner: scheduler.owner(root),
    workers: capacity.workers,
    memoryMiB: capacity.memoryMiB,
  });
  try {
    await control(root, run);
    const deadline = Date.now() + 3000;
    while (
      (await control(root, run, "status")).results[0]!.status !== "queued" &&
      Date.now() < deadline
    )
      await Bun.sleep(50);
    await writeFile(path.join(root, "source.txt"), "changed while waiting");
    scheduler.release(ticket);
    const done = await completed(root, run);
    expect(done.status).toBe("completed");
    expect(done.error).toBeUndefined();
    expect(done.results[0]!.status).toBe("passed");
    expect(done.environmentChanges).toEqual(["source.txt"]);
    await expect(Bun.file(path.join(root, ".orkestrator/should-not-run")).exists()).resolves.toBe(
      true,
    );
  } finally {
    scheduler.release(ticket);
    scheduler.close();
  }
});

test("HEAD change during host admission still refuses stale validation", async () => {
  const { root, run, git } = await fixture([command("check", "touch .orkestrator/should-not-run")]);
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
  });
  const capacity = scheduler.capacity();
  const ticket = scheduler.enqueue({
    owner: scheduler.owner(root),
    workers: capacity.workers,
    memoryMiB: capacity.memoryMiB,
  });
  try {
    await control(root, run);
    const deadline = Date.now() + 3000;
    while (
      (await control(root, run, "status")).results[0]!.status !== "queued" &&
      Date.now() < deadline
    )
      await Bun.sleep(50);
    await writeFile(path.join(root, "source.txt"), "committed while waiting\n");
    git("add", ".");
    git("commit", "-m", "moved head while queued");
    scheduler.release(ticket);
    const done = await completed(root, run);
    expect(done.status).toBe("failed");
    expect(done.error).toContain("HEAD changed");
    expect(done.results[0]!.stdoutPath).toBeNull();
    await expect(Bun.file(path.join(root, ".orkestrator/should-not-run")).exists()).resolves.toBe(
      false,
    );
  } finally {
    scheduler.release(ticket);
    scheduler.close();
  }
});

test("queue deadline and queued cancellation produce no command side effects", async () => {
  const { root, run } = await fixture([command("check", "touch .orkestrator/should-not-run")]);
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
  });
  const capacity = scheduler.capacity();
  const ticket = scheduler.enqueue({
    owner: scheduler.owner(root),
    workers: capacity.workers,
    memoryMiB: capacity.memoryMiB,
  });
  try {
    await control(root, run, "start", { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "1000" });
    const done = await completed(root, run);
    expect(done.status).toBe("completed");
    expect(done.results[0]).toMatchObject({
      status: "incomplete",
      stdoutPath: null,
      durationMs: 0,
    });
    expect(
      parseReviewPreparationValidation(validationPreparation(done).validation, done.id)[0]!.status,
    ).toBe("incomplete");
    const cancelled = newReviewValidationRun(run.id + "-cancel", run.plan);
    fixtures.push({ root, run: cancelled });
    await control(root, cancelled);
    await Bun.sleep(150);
    expect((await control(root, cancelled, "cancel")).status).toBe("cancelled");
    expect(await Bun.file(path.join(root, ".orkestrator/should-not-run")).exists()).toBe(false);
  } finally {
    scheduler.release(ticket);
    scheduler.close();
  }
});

test("cooperative group admission avoids double reservation and excludes host wait from command timeout", async () => {
  const { root, run, git } = await fixture([
    command("check", "bun cooperative.ts", {
      weight: 2,
      timeoutMs: 1000,
      resources: ["shared-database"],
    }),
  ]);
  await writeFile(
    path.join(root, ".orkestrator-test-scheduler.json"),
    JSON.stringify({ version: 1, cooperativeCommands: ["bun cooperative.ts"] }),
  );
  const modulePath = path.resolve(import.meta.dir, "../../../../../scripts/test-admission.ts");
  await writeFile(
    path.join(root, "cooperative.ts"),
    `import { createTestAdmission } from ${JSON.stringify(modulePath)};
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const result = await admission.run({ name: "fixture", command: "unused", args: [], workers: 1 }, async () => { console.log("test executed"); await Bun.sleep(50); return { status: 0 }; });
admission.close(); process.exitCode = result.status ?? 1;
`,
  );
  git("add", ".");
  git("commit", "-m", "cooperative runner");
  run.plan.headRef = git("rev-parse", "HEAD");
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
  });
  const ticket = scheduler.enqueue({
    owner: scheduler.owner(root),
    workers: 1,
    memoryMiB: 1,
    resources: scheduler.resources(scheduler.owner(root), ["shared-database"]),
  });
  try {
    await control(root, run);
    await waitUntilQueued(root, run);
    await Bun.sleep(1050);
    const waiting = await control(root, run, "status");
    expect(waiting.results[0]!.status).toBe("queued");
    scheduler.release(ticket);
    const done = await completed(root, run);
    expect(done.results[0]!.status).toBe("passed");
    expect(done.results[0]!.queuedMs).toBeGreaterThan(1000);
    expect(done.results[0]!.durationMs).toBeLessThan(1000);
    expect(await readFile(path.join(root, done.results[0]!.stdoutPath!), "utf8")).toContain(
      "test executed",
    );
  } finally {
    scheduler.release(ticket);
    scheduler.close();
  }
});

test("a command that expires while queued keeps no stale queue explanation", async () => {
  const { root, run } = await fixture([command("blocked", "printf blocked")]);
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
    workers: 1,
    memoryMiB: 64,
  });
  const blocker = scheduler.enqueue({ owner: "b".repeat(64), workers: 1, memoryMiB: 64 });
  try {
    // The worker publishes "queued" together with its reason, and the test reads
    // that state file directly (no control process per poll), so seeing it needs
    // only a few 20 ms polls; 3 s of queueing leaves wide margin before expiry.
    await control(root, run, "start", { ORKESTRATOR_TEST_QUEUE_TIMEOUT_MS: "3000" });
    const queued = await observeUntil(
      root,
      run,
      (next) => next.results[0]?.status === "queued" && next.results[0].queueReason !== undefined,
      3000,
    );
    expect(queued.results[0]!.queueReason).toContain("worker slots");
    let done = await control(root, run, "status");
    const deadline = Date.now() + 12000;
    while (["planned", "running"].includes(done.status) && Date.now() < deadline) {
      await Bun.sleep(50);
      done = await control(root, run, "status");
    }
    expect(done.results[0]!.status).toBe("incomplete");
    expect(done.results[0]!.limitation).toContain("Host capacity wait expired");
    expect(done.results[0]!.queueReason).toBeUndefined();
  } finally {
    scheduler.release(blocker);
    scheduler.close();
  }
}, 20000);

test("review validation queues across worktrees and rehydrates hashed artifacts", async () => {
  const first = await fixture([
    command(
      "first",
      "while [ ! -f .orkestrator/release-first ]; do sleep 0.1; done; printf first-output",
      { timeoutMs: 20000 },
    ),
  ]);
  const second = await fixture([command("second", "printf second-output")]);
  const schedulerDirectory = await mkdtemp(path.join(tmpdir(), "review-shared-scheduler-"));
  const scheduler = createHostTestScheduler({
    directory: schedulerDirectory,
    workers: 2,
    memoryMiB: 4096,
  });
  const blocker = scheduler.enqueue({ owner: "c".repeat(64), workers: 1, memoryMiB: 1 });
  const env = {
    ORKESTRATOR_TEST_SCHEDULER_DIR: schedulerDirectory,
    ORKESTRATOR_TEST_HOST_WORKERS: "2",
    ORKESTRATOR_TEST_HOST_MEMORY_MIB: "4096",
  };
  try {
    await control(first.root, first.run, "start", env);
    const firstDeadline = Date.now() + 8000;
    let firstState = await control(first.root, first.run, "status");
    while (
      ["pending", "queued"].includes(firstState.results[0]!.status) &&
      ["planned", "running"].includes(firstState.status) &&
      Date.now() < firstDeadline
    ) {
      await Bun.sleep(50);
      firstState = await control(first.root, first.run, "status");
    }
    expect(firstState.results[0]!.status).toBe("running");
    await control(second.root, second.run, "start", env);
    // The second worktree waits for the one remaining host slot.
    const secondDeadline = Date.now() + 5000;
    let secondState = await control(second.root, second.run, "status");
    while (
      secondState.results[0]!.status === "pending" &&
      ["planned", "running"].includes(secondState.status) &&
      Date.now() < secondDeadline
    ) {
      await Bun.sleep(50);
      secondState = await control(second.root, second.run, "status");
    }
    expect(secondState.results[0]!.status).toBe("queued");
    // Release the held first command only after the queued observation is
    // recorded, so host admission cannot be outrun by spawn latency.
    await mkdir(path.join(first.root, ".orkestrator"), { recursive: true });
    await writeFile(path.join(first.root, ".orkestrator", "release-first"), "release");
    scheduler.release(blocker);
    const doneFirst = await completed(first.root, first.run);
    const doneSecond = await completed(second.root, second.run);
    expect(doneFirst.results[0]!.status).toBe("passed");
    expect(doneSecond.results[0]!.status).toBe("passed");
    expect(doneFirst.results[0]!.stdoutSha256).toHaveLength(64);
    expect(doneSecond.results[0]!.stdoutSha256).toHaveLength(64);
  } finally {
    scheduler.release(blocker);
    scheduler.close();
    await rm(schedulerDirectory, { recursive: true, force: true });
  }
}, 30000);

for (const duplicate of [false, true]) {
  test(`changed evidence survives general ${duplicate ? "duplicate" : "coverage"}`, async () => {
    const { root, run } = await fixture([
      command("suite", duplicate ? "sleep 0.2" : "exit 1", {
        scope: "general",
        resources: ["dist"],
      }),
      command("changed", "sleep 0.2", { scope: "changed", resources: ["dist"] }),
    ]);
    await writeFile(
      path.join(root, ".orkestrator-test-scheduler.json"),
      JSON.stringify({
        version: 1,
        cooperativeCommands: [],
        commandProfiles: {
          [run.plan.commands[0]!.command]: { covers: [run.plan.commands[1]!.command] },
        },
      }),
    );
    const done = await completed(root, run);
    expect(done.results[1]!.status).toBe("passed");
    expect(done.results[1]!.exitCode).toBe(0);
    expect(done.results[1]!.stdoutPath).toBeTruthy();
    expect(done.results[0]!.status).toBe(duplicate ? "skipped" : "failed");
    if (!duplicate)
      expect(Date.parse(done.results[1]!.startedAt!)).toBeLessThan(
        Date.parse(done.results[0]!.startedAt!),
      );
  });
}

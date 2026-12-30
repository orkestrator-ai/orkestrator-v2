// Review validation worker: a finished result keeps its wait for the machine apart from its run's own waits.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createHostTestScheduler } from "@orkestrator/protocol/node/host-test-scheduler";
import {
  cleanupReviewValidationFixtures,
  command,
  completed,
  control,
  cooperativeFixture,
  fixture,
  observeUntil,
} from "./validation-worker-test-support.js";

// As the other worker files: real processes, whose own bounds run to 12 s.
setDefaultTimeout(60_000);
afterEach(cleanupReviewValidationFixtures);

const OWN_WAIT_MS = 600;
const MACHINE_WAIT_MS = 400;
const GATE = "host:machine-wait-gate";

/** Another checkout's build that holds {@link GATE} until it is released. */
function holdGate(root: string) {
  const scheduler = createHostTestScheduler({
    directory: path.join(root, ".orkestrator", "scheduler"),
    workers: 8,
    memoryMiB: 8192,
  });
  const ticket = scheduler.enqueue({
    owner: "b".repeat(64),
    workers: 1,
    memoryMiB: 1,
    resources: scheduler.resources(scheduler.owner(root), [GATE]),
  });
  expect(scheduler.poll(ticket).state).toBe("running");
  return { release: () => scheduler.release(ticket), close: () => scheduler.close() };
}

const COOPERATIVE = `import { createTestAdmission } from __MODULE__;
const admission = createTestAdmission(import.meta.dir, process.env, console.log);
const result = await admission.run({ name: "fixture", command: "unused", args: [], workers: 1 }, async () => { await Bun.sleep(300); return { status: 0 }; });
admission.close(); process.exitCode = result.status ?? 1;`;

test.each(["ordinary", "cooperative"])(
  "a finished %s command says how much of its wait was the machine's",
  async (kind) => {
    const commands = [
      command("build", "until [ -f .orkestrator/release-build ]; do sleep 0.02; done", {
        resources: ["dist"],
        timeoutMs: 20_000,
      }),
      command("check", kind === "ordinary" ? "sleep 0.3" : "bun cooperative.ts", {
        resources: ["dist", GATE],
        timeoutMs: 20_000,
      }),
    ];
    const { root, run } =
      kind === "ordinary"
        ? await fixture(commands)
        : await cooperativeFixture(commands, { "cooperative.ts": COOPERATIVE });
    const gate = holdGate(root);
    try {
      await control(root, run);
      // First it waits for its own run's build, which says nothing about the machine.
      const own = await observeUntil(
        root,
        run,
        ({ results: [, check] }) =>
          check!.status === "queued" && (check!.queuedMs ?? 0) >= OWN_WAIT_MS,
        10_000,
      );
      expect(own.results[1]!.machineWaitMs).toBe(0);
      await writeFile(path.join(root, ".orkestrator/release-build"), "release");
      // Then for the machine, where another build holds what it needs.
      await observeUntil(
        root,
        run,
        ({ results: [, check] }) =>
          check!.status === "queued" && (check!.machineWaitMs ?? 0) >= MACHINE_WAIT_MS,
        15_000,
      );
      gate.release();
      const [build, check] = (await completed(root, run)).results;
      expect([build!.status, check!.status]).toEqual(["passed", "passed"]);
      expect(check!.machineWaitMs).toBeGreaterThanOrEqual(MACHINE_WAIT_MS);
      expect(check!.queuedMs! - check!.machineWaitMs!).toBeGreaterThanOrEqual(OWN_WAIT_MS);
      // The value that says "still waiting, or never started" is gone as before.
      expect(check!.capacityWaitMs).toBeUndefined();
      expect(build!.machineWaitMs).toBeLessThanOrEqual(build!.queuedMs!);
    } finally {
      gate.release();
      gate.close();
    }
  },
);

test("a command cancelled in the machine's queue keeps the wait it had", async () => {
  const { root, run } = await fixture([command("check", "true", { resources: [GATE] })]);
  const gate = holdGate(root);
  try {
    await control(root, run);
    await observeUntil(
      root,
      run,
      ({ results: [check] }) => (check!.machineWaitMs ?? 0) >= MACHINE_WAIT_MS,
      10_000,
    );
    await control(root, run, "cancel");
    const done = await observeUntil(root, run, ({ status }) => status === "cancelled", 10_000);
    expect(done.results[0]!.status).toBe("incomplete");
    expect(done.results[0]!.machineWaitMs).toBeGreaterThanOrEqual(MACHINE_WAIT_MS);
    expect(done.results[0]!.machineWaitMs).toBeLessThanOrEqual(done.results[0]!.queuedMs!);
  } finally {
    gate.release();
    gate.close();
  }
});

test("a cooperative runner that never reported leaves the machine wait unknown", async () => {
  const { root, run } = await cooperativeFixture([command("check", "bun silent.ts")], {
    "silent.ts": "process.exit(0);",
  });
  const [check] = (await completed(root, run)).results;
  expect(check!.limitation).toContain("did not seal its scheduling result");
  expect(check!.queuedMs).toBeGreaterThanOrEqual(0);
  expect(check).not.toHaveProperty("machineWaitMs");
});

import { expect, test } from "bun:test";
import { ADMISSION_TIMEOUT_MESSAGE, createScenarioAdmission } from "./account-switch-admission";

const FAR = () => Date.now() + 60_000;

/** A scenario that holds its slot until the test finishes it. */
function held() {
  const done = Promise.withResolvers<void>();
  let release: () => void = () => {};
  const started = Promise.withResolvers<void>();
  return {
    started: started.promise,
    finish: () => done.resolve(),
    fail: (error: Error) => done.reject(error),
    settle: () => release(),
    work: async (free: () => void) => {
      release = free;
      started.resolve();
      await done.promise;
      return "evidence";
    },
  };
}

test("admits up to the limit and starts the next scenario when one ends", async () => {
  const admission = createScenarioAdmission(2);
  const first = held();
  const second = held();
  const third = held();
  const runs = [first, second, third].map((entry) => admission.run(FAR(), entry.work));
  await Promise.all([first.started, second.started]);
  expect(admission.active).toBe(2);
  let thirdStarted = false;
  void third.started.then(() => {
    thirdStarted = true;
  });
  // Flush the microtask queue: the third is still queued behind two slots.
  await Promise.resolve();
  expect(thirdStarted).toBe(false);

  first.finish();
  await third.started;
  expect(admission.active).toBe(2);
  second.finish();
  third.finish();
  expect(await Promise.all(runs)).toEqual(["evidence", "evidence", "evidence"]);
  expect(admission.active).toBe(0);
});

test("settling frees the slot early, and only once", async () => {
  const admission = createScenarioAdmission(1);
  const first = held();
  const second = held();
  const third = held();
  const firstRun = admission.run(FAR(), first.work);
  await first.started;
  const secondRun = admission.run(FAR(), second.work);
  // The host reports `settling` twice (its IPC and then its exit): one slot.
  first.settle();
  first.settle();
  await second.started;
  expect(admission.active).toBe(1);
  const thirdRun = admission.run(FAR(), third.work);
  let thirdStarted = false;
  void third.started.then(() => {
    thirdStarted = true;
  });
  // The first scenario ending after it settled frees nothing more.
  first.finish();
  await firstRun;
  await Promise.resolve();
  expect(thirdStarted).toBe(false);
  expect(admission.active).toBe(1);
  second.finish();
  await third.started;
  third.finish();
  await Promise.all([secondRun, thirdRun]);
  expect(admission.active).toBe(0);
});

test("a host that fails before it settles still frees its slot", async () => {
  const admission = createScenarioAdmission(1);
  const failing = held();
  const next = held();
  const failed = admission.run(FAR(), failing.work);
  await failing.started;
  const nextRun = admission.run(FAR(), next.work);
  failing.fail(new Error("The scenario exited 1"));
  await expect(failed).rejects.toThrow("The scenario exited 1");
  await next.started;
  next.finish();
  expect(await nextRun).toBe("evidence");
  expect(admission.active).toBe(0);
});

test("gives up at the deadline without taking a slot or starting the scenario", async () => {
  const admission = createScenarioAdmission(1);
  const holder = held();
  const holderRun = admission.run(FAR(), holder.work);
  await holder.started;
  let started = false;
  await expect(
    admission.run(Date.now() + 20, async () => {
      started = true;
      return "evidence";
    }),
  ).rejects.toThrow(ADMISSION_TIMEOUT_MESSAGE);
  expect(started).toBe(false);
  expect(admission.active).toBe(1);
  holder.finish();
  await holderRun;
  expect(admission.active).toBe(0);
});

test("a deadline already passed is refused even with a free slot", async () => {
  const admission = createScenarioAdmission(1);
  await expect(admission.run(Date.now() - 1, async () => "evidence")).rejects.toThrow(
    ADMISSION_TIMEOUT_MESSAGE,
  );
  expect(admission.active).toBe(0);
});

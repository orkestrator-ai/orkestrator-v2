import { expect, test } from "bun:test";
import {
  deletionWaitText,
  failedDeletionMark,
  followDeletion,
  type DeletionWait,
} from "./environment-deletion-follow.js";

const QUICK = { pollMs: 1, limitMs: 5_000, notStartedMs: 15 };
const away = new Error("Not connected.");
const environment = (fields: object = {}) => ({ id: "env", name: "Worker", ...fields });
const deleting = (deletionStep?: string, more: object = {}) =>
  environment({ lifecycleOperation: "deleting", deletionStep, ...more });

/** Answers each read in turn, then keeps repeating the last answer. */
function follow(
  answers: unknown[],
  options: Partial<Parameters<typeof followDeletion>[0]> = {},
): { end: ReturnType<typeof followDeletion>; waits: DeletionWait[] } {
  const waits: DeletionWait[] = [];
  const rest = [...answers];
  const end = followDeletion({
    environmentId: "env",
    read: async () => {
      const answer = rest.length > 1 ? rest.shift() : rest[0];
      if (answer instanceof Error) throw answer;
      return answer;
    },
    onWait: (wait) => void waits.push(wait),
    earlier: null,
    timing: QUICK,
    ...options,
  });
  return { end, waits };
}

test("each step is told once, through a lost connection, until the environment is gone", async () => {
  const { end, waits } = follow([
    away,
    deleting(),
    deleting("container"),
    deleting("container"),
    away,
    away,
    deleting("worktree"),
    deleting("a-newer-step"),
    null,
  ]);
  expect(await end).toEqual({ outcome: "deleted" });
  expect(waits).toEqual([
    { unreachable: true },
    { deleting: true },
    { deleting: true, step: "container" },
    { deleting: true, step: "container", unreachable: true },
    { deleting: true, step: "worktree" },
    { deleting: true },
  ]);
});

test("the machine's recorded error ends it with that reason", async () => {
  const { end } = follow([
    deleting("worktree"),
    deleting("worktree", { deletionError: "Disk is full" }),
  ]);
  expect(await end).toEqual({ outcome: "failed", reason: "Disk is full" });
});

test("an environment that stays and is not being deleted was not deleted", async () => {
  expect(await follow([environment()]).end).toEqual({
    outcome: "failed",
    reason: "The machine did not carry it out. Ask again to delete it.",
  });
});

test("one that waits behind other work, or begins late, is waited for", async () => {
  const busy = environment({ lifecycleOperation: "starting" });
  const { end } = follow([...Array.from({ length: 40 }, () => busy), environment(), null]);
  expect(await end).toEqual({ outcome: "deleted" });
});

test("a failure from before the deletion is not its result", async () => {
  const old = deleting("worktree", { deletionRequestedAt: "1", deletionError: "Old" });
  const earlier = failedDeletionMark(old);
  expect(failedDeletionMark(environment())).toBeNull();
  expect(failedDeletionMark(null)).toBeNull();
  expect(await follow([old, deleting("container"), null], { earlier }).end).toEqual({
    outcome: "deleted",
  });
  const again = deleting("worktree", { deletionRequestedAt: "2", deletionError: "Old" });
  expect(await follow([old, again], { earlier }).end).toEqual({ outcome: "failed", reason: "Old" });
  // It never began: the failure it still carries says what is wrong there.
  expect(await follow([old], { earlier }).end).toEqual({ outcome: "failed", reason: "Old" });
});

test("a failure nobody knew of before counts only once the deletion had time to begin", async () => {
  const old = { deletionRequestedAt: "1", deletionError: "Old" };
  const queued = environment({ ...old, lifecycleOperation: "merging" });
  const unknown = { earlier: undefined };
  expect(
    await follow(
      [...Array.from({ length: 30 }, () => queued), deleting("container"), null],
      unknown,
    ).end,
  ).toEqual({ outcome: "deleted" });
  // It still stands after that: it says what is wrong there.
  const started = Date.now();
  expect(await follow([deleting("worktree", old)], unknown).end).toEqual({
    outcome: "failed",
    reason: "Old",
  });
  expect(Date.now() - started).toBeGreaterThanOrEqual(QUICK.notStartedMs - 1);
  // One that appears after an answer without a failure is this deletion's own.
  expect(
    await follow([deleting("worktree"), deleting("worktree", old)], {
      ...unknown,
      timing: { ...QUICK, notStartedMs: 60_000 },
    }).end,
  ).toEqual({ outcome: "failed", reason: "Old" });
});

test("a container that is being stopped or rebuilt is other work the deletion waits for", async () => {
  const working = environment({
    lifecycleOperation: "",
    containerLifecycle: { operation: { kind: "stop", status: "running" } },
  });
  expect(await follow([...Array.from({ length: 40 }, () => working), null]).end).toEqual({
    outcome: "deleted",
  });
  const ended = environment({
    containerLifecycle: { operation: { kind: "stop", status: "needs-attention" } },
  });
  expect(await follow([ended]).end).toMatchObject({ outcome: "failed" });
});

test("a limit from an earlier run is kept", async () => {
  const end = follow([away], { endsAt: Date.now() - 1, timing: { ...QUICK, limitMs: 60_000 } }).end;
  expect(await end).toMatchObject({ outcome: "unknown" });
});

test("another environment's record is no answer, whatever its name", async () => {
  const other = { ...environment(), id: "made-later" };
  expect(await follow([other, undefined, null]).end).toEqual({ outcome: "deleted" });
  expect(await follow([other], { timing: { ...QUICK, limitMs: 20 } }).end).toMatchObject({
    outcome: "unknown",
  });
});

test("at the limit the outcome is unknown, and the reason says what is known", async () => {
  const timing = { ...QUICK, limitMs: 10, notStartedMs: 1_000 };
  const reasonOf = async (answer: unknown) => {
    const end = await follow([answer], { timing }).end;
    expect(end.outcome).toBe("unknown");
    return "reason" in end ? end.reason : "";
  };
  expect(await reasonOf(away)).toContain("could not be reached, so the outcome is unknown");
  expect(await reasonOf(deleting("worktree"))).toContain("was still deleting it");
  expect(await reasonOf(environment())).toContain("did not say");
});

test("stopping ends the wait at once and says nothing about the deletion", async () => {
  const stop = new AbortController();
  const { end, waits } = follow([deleting()], {
    signal: stop.signal,
    timing: { ...QUICK, pollMs: 60_000, limitMs: 120_000 },
  });
  while (!waits.length) await Bun.sleep(1);
  stop.abort();
  expect(await end).toEqual({ outcome: "stopped" });
});

test("a wait that cannot be shown or saved goes on", async () => {
  const onWait = () => Promise.reject(new Error("Disk is full"));
  expect(await follow([deleting(), null], { onWait }).end).toEqual({ outcome: "deleted" });
});

test("the wait reads as one sentence", () => {
  expect(deletionWaitText("Desk", { sent: true })).toBe("Waiting for Desk.");
  expect(deletionWaitText("Desk", {})).toBe("Asking Desk whether it is being deleted.");
  expect(deletionWaitText("Desk", { deleting: true })).toBe("Still being deleted.");
  expect(deletionWaitText("Desk", { deleting: true, step: "worktree" })).toBe(
    "Still being deleted: removing the worktree.",
  );
  expect(deletionWaitText("Desk", { deleting: true, step: "newer" as never })).toBe(
    "Still being deleted.",
  );
  expect(deletionWaitText("Desk", { deleting: true, unreachable: true })).toContain(
    "Desk does not answer",
  );
});

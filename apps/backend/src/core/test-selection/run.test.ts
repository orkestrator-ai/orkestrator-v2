/**
 * The run of a checked test list, followed pass by pass on a fake clock: a test
 * runner that hangs or is gone, and a failure beside tests that still wait.
 */
import { describe, expect, test } from "bun:test";
import {
  changeTestHoldWords,
  handOverTests,
  isChangeTestState,
  newChangeTestState,
  silentTestRunner,
  type ChangeTestRules,
} from "@orkestrator/protocol/change-tests";
import {
  REVIEW_VALIDATION_WORKER_LOST,
  REVIEW_VALIDATION_WORKER_SILENT_MS,
  type ReviewValidationResult,
  type ReviewValidationRun,
} from "@orkestrator/protocol/review-workflow";
import { MAX_UNREAD_TRIES, ValidationUnreadError } from "../review/validation-status.js";
import { lostWorkerNote } from "../review/validation-worker-ends.js";
import { testGeneratedReviewPackage } from "../build-pipeline/test-fixtures.js";
import { MAX_CAPACITY_WAIT_MS } from "./capacity.js";
import { FAILURE_WAIT_MS } from "./run-id.js";
import { advanceChangeTests, type ChangeTestSubject } from "./run.js";
import { LOST_WORKER, SILENT_WORKER } from "./settle.js";
import { entry, list, report, scanOf } from "./test-selection-test-support.js";

const SECOND = 1_000;
const HOUR = 3_600_000;
const FAST = "src/app.test.ts";
const SLOW = "bun run long-suite";

/** A change with one test file and one long command, and the worker that runs them. */
function change(rules: ChangeTestRules = "required") {
  const host = {
    at: Date.parse("2026-12-26T10:00:00.000Z"),
    /** The worker's process: it reports, hangs or has ended. */
    worker: "answers" as "answers" | "hangs" | "ended",
    silentSince: 0,
    /** Why no request about the run gets an answer. */
    silent: undefined as string | undefined,
    /** Whether a cancel can end what is there. */
    ends: true,
    /** What the commands say once a cancel ended them. */
    cut: {} as Record<string, Partial<ReviewValidationResult>>,
    /** The worker obeyed a cancel whose answer was lost. */
    cancelled: false,
    results: {} as Record<string, Partial<ReviewValidationResult>>,
    calls: [] as string[],
    /** How the reader of per-test results answers, and what it was asked to look for. */
    reader: "reads" as "reads" | "has no verdicts" | "fails",
    lookedFor: [] as string[][],
    saves: 0,
  };
  const tests = handOverTests(
    newChangeTestState(rules),
    "build",
    list([FAST], {
      tests: [
        ...list([FAST]).tests,
        { kind: "command", target: SLOW, reason: "It covers the whole path." },
      ],
      checks: [],
    }),
  );
  const subject: ChangeTestSubject = {
    environmentId: "env",
    round: 1,
    tests,
    run: undefined,
    resultPackage: undefined,
    archiveRun: () => {
      subject.run = undefined;
    },
    save: async () => void (host.saves += 1),
    targetBranch: async () => "main",
    limitations: async () => [],
  };
  const now = (run: ReviewValidationRun): ReviewValidationRun => ({
    ...run,
    status: "running",
    results: run.results.map((result) => ({
      ...result,
      ...host.results[result.command.includes(FAST) ? FAST : result.command],
    })),
  });
  const invoke = async (command: string, args: Record<string, unknown>): Promise<unknown> => {
    const run = args.run as ReviewValidationRun;
    if (command === "scan_change_tests") return scanOf({}, [FAST]);
    if (command === "seal_change_test_run")
      return {
        ...testGeneratedReviewPackage({ ...args, packageId: run.id }),
        headRef: run.plan.headRef,
      };
    if (command === "get_review_validation_tests") {
      if (host.reader === "fails") throw new Error("The results are gone");
      const failed = host.results[FAST]?.status === "failed";
      const found = report({ [FAST]: failed ? "failed" : "passed" });
      if (host.reader === "has no verdicts") delete found.verdicts;
      const lookFor = args.lookFor as string[];
      host.lookedFor.push(lookFor);
      if (failed && lookFor.length > 0) found.tests[0]!.namesMissing = lookFor;
      found.lookedFor = lookFor.map((name) => ({ name, state: "missing" }));
      return found;
    }
    host.calls.push(command);
    if (host.silent) throw new Error(host.silent);
    if (command === "cancel_review_validation") {
      if (!host.ends) throw new Error("Validation cancellation has not settled");
      host.worker = "answers";
      Object.assign(host.results, host.cut);
      return { ...now(run), status: "cancelled" };
    }
    if (host.cancelled) return { ...now(run), status: "cancelled" };
    if (host.worker === "answers") {
      const next = now(run);
      const open = next.results.some((result) =>
        ["pending", "queued", "running"].includes(result.status),
      );
      return open ? next : { ...next, status: "completed" };
    }
    throw new Error(
      `${REVIEW_VALIDATION_WORKER_LOST}${lostWorkerNote(host.silentSince, host.worker === "ended")}. Validation control failed`,
    );
  };
  const pass = (seconds = 0) => {
    host.at += seconds * SECOND;
    return advanceChangeTests(subject, {
      invoke: invoke as never,
      writeArtifact: async () => {},
      log: { info: () => {}, warn: () => {} },
      logFields: {},
      now: () => host.at,
    });
  };
  /** The worker stops answering now; `silent` is how long ago it last did. */
  const breaks = (worker: "hangs" | "ended", silent = 31) => {
    host.worker = worker;
    host.silentSince = host.at - silent * SECOND;
  };
  const cancels = () => host.calls.filter((call) => call === "cancel_review_validation").length;
  return { host, subject, pass, breaks, cancels, state: () => subject.tests! };
}

const queued = (waitedMs: number, extra: Partial<ReviewValidationResult> = {}) => ({
  status: "queued" as const,
  queuedMs: waitedMs,
  capacityWaitMs: waitedMs,
  ...extra,
});

describe("a claim that a test cannot run here", () => {
  /** The step after a Fix that committed nothing and only said what is missing. */
  async function afterFix(read: "reads" | "has no verdicts" | "fails") {
    const { host, subject, pass, state } = change();
    host.results[FAST] = { status: "failed", exitCode: 1, stdoutPath: "out.txt" };
    host.results[SLOW] = { status: "passed", exitCode: 0, stdoutPath: "out.txt" };
    while ((await pass()).kind === "waiting") {}
    const item = entry(state(), FAST);
    expect(item).toMatchObject({ status: "failed", verdict: "related" });
    subject.tests = handOverTests(
      state(),
      "fix",
      list([FAST], { checks: [], cannotRunHere: [{ test: `${FAST} case`, missing: "ffmpeg" }] }),
    );
    host.reader = read;
    const started = host.calls.length;
    const next = await pass();
    return { next, item: entry(state(), FAST), state, lookedFor: host.lookedFor, started, host };
  }

  test("is settled from the results that are there, without running anything", async () => {
    const { next, item, state, lookedFor, started, host } = await afterFix("reads");
    expect(next).toEqual({ kind: "settled" });
    expect(host.calls).toHaveLength(started);
    expect(lookedFor.at(-1)).toEqual(["ffmpeg"]);
    expect(item.machineProblem).toBe("The tool `ffmpeg` is missing on this machine.");
    expect(state().cannotRunHere).toMatchObject([{ missing: "ffmpeg", holds: true }]);
  });

  test.each(["has no verdicts", "fails"] as const)(
    "makes its test run once more where the reader %s",
    async (read) => {
      const { next, item, state } = await afterFix(read);
      expect(next).toEqual({ kind: "waiting" });
      expect(item).toMatchObject({
        status: "pending",
        rerunReason: "Fix said that some of its tests cannot run on this machine.",
      });
      // Still open, to be judged with that run.
      expect(state().cannotRunHere).toEqual([{ test: `${FAST} case`, missing: "ffmpeg" }]);
    },
  );
});

describe("a request the environment did not answer", () => {
  test("is made again, and starts no second run", async () => {
    const { host, subject, pass, state } = change();
    host.results[FAST] = { status: "passed", exitCode: 0, stdoutPath: "out.txt" };
    host.results[SLOW] = { status: "passed", exitCode: 0, stdoutPath: "out.txt" };
    host.silent = "Command timed out";
    expect(await pass()).toEqual({ kind: "waiting" });
    expect(await pass()).toEqual({ kind: "waiting" });
    const { id } = subject.run!;
    expect(subject.run).toMatchObject({ status: "planned", unread: { tries: 1 } });
    // Nothing is held against the runner: nobody could ask it.
    expect(silentTestRunner(state())).toBeUndefined();
    host.silent = undefined;
    let last = await pass(6);
    for (let count = 0; count < 5 && last.kind === "waiting"; count += 1) last = await pass(6);
    expect(last).toEqual({ kind: "settled" });
    expect(state().runs.map((run) => run.runId)).toEqual([id]);
  });

  test("ends the pass at the limit, with the run and its count saved", async () => {
    const { host, subject, pass } = change();
    await pass();
    await pass();
    host.silent = "Command timed out";
    const asking = async () => {
      for (let count = 0; count <= MAX_UNREAD_TRIES; count += 1) await pass(61);
    };
    const saves = host.saves;
    await expect(asking()).rejects.toBeInstanceOf(ValidationUnreadError);
    expect(subject.run).toMatchObject({ status: "running", unread: { exhausted: true } });
    expect(host.saves).toBeGreaterThan(saves);
    expect(host.calls).not.toContain("cancel_review_validation");
  });
});

describe("a test runner that hangs", () => {
  test("is waited for until it was silent for two minutes, then a new run starts by itself", async () => {
    const { host, subject, pass, breaks, cancels, state } = change();
    await pass();
    await pass();
    const first = subject.run!.id;
    breaks("hangs");
    expect(await pass()).toEqual({ kind: "waiting" });
    // Whoever looks reads that it does not answer, and since when.
    const since = new Date(host.silentSince).toISOString();
    expect(silentTestRunner(state())).toBe(since);
    expect(changeTestHoldWords(state())?.step).toBe("Runner does not answer");
    expect(isChangeTestState(JSON.parse(JSON.stringify(state())))).toBe(true);
    for (let silent = 41; silent < 120; silent += 10) await pass(10);
    expect(cancels()).toBe(0);
    expect(subject.run!.id).toBe(first);
    await pass(REVIEW_VALIDATION_WORKER_SILENT_MS / SECOND - 100);
    expect(cancels()).toBe(1);
    expect(entry(state(), FAST)).toMatchObject({
      status: "pending",
      unstarted: { runs: 1, reason: SILENT_WORKER, cause: "runner-lost" },
    });
    for (let count = 0; count < 3 && subject.run?.id === first; count += 1) await pass(60);
    expect(subject.run!.id).not.toBe(first);
    expect(silentTestRunner(state())).toBeUndefined();
  });

  test("is left alone when it answers again in time", async () => {
    const { host, subject, pass, breaks, cancels, state } = change();
    await pass();
    await pass();
    const first = subject.run!.id;
    breaks("hangs");
    await pass();
    host.worker = "answers";
    await pass(10);
    expect(silentTestRunner(state())).toBeUndefined();
    // A later silence starts its own count.
    breaks("hangs");
    await pass(300);
    expect(cancels()).toBe(0);
    expect(subject.run!.id).toBe(first);
  });

  test("counts only once two looks found the same last sign of life", async () => {
    // After the machine slept for hours every worker looks silent for hours.
    const { host, pass, breaks, cancels } = change();
    await pass();
    await pass();
    breaks("hangs", 8 * 3_600);
    await pass();
    expect(cancels()).toBe(0);
    host.silentSince = host.at;
    await pass(31);
    expect(cancels()).toBe(0);
    host.worker = "answers";
    await pass(1);
    expect(cancels()).toBe(0);
  });

  test("keeps its run while it cannot be ended, so that no command runs twice", async () => {
    const { host, subject, pass, breaks, cancels, state } = change();
    await pass();
    await pass();
    const first = subject.run!.id;
    host.ends = false;
    breaks("hangs");
    await pass();
    await pass(120);
    expect(cancels()).toBe(1);
    await pass(5);
    expect(cancels()).toBe(1);
    expect(silentTestRunner(state())).toBe(new Date(host.silentSince).toISOString());
    await pass(30);
    expect(cancels()).toBe(2);
    expect(subject.run!.id).toBe(first);
    expect(host.calls.filter((call) => call === "start_review_validation")).toHaveLength(1);
    host.ends = true;
    await pass(60);
    expect(cancels()).toBe(3);
    expect(entry(state(), FAST).unstarted!.reason).toBe(SILENT_WORKER);
  });

  test("whose process has ended is replaced at once", async () => {
    const { pass, breaks, cancels, state } = change();
    await pass();
    await pass();
    breaks("hangs");
    await pass();
    breaks("ended", 41);
    await pass(10);
    expect(cancels()).toBe(1);
    expect(entry(state(), FAST).unstarted!.reason).toBe(LOST_WORKER);
  });

  test("is asked again at once when its process ends after a cancel that failed", async () => {
    const { host, pass, breaks, cancels, state } = change();
    await pass();
    await pass();
    host.ends = false;
    breaks("hangs");
    await pass();
    await pass(120);
    expect(cancels()).toBe(1);
    // The pause has 29 seconds left, and the end of the process makes it pointless.
    breaks("ended", 152);
    await pass(1);
    expect(cancels()).toBe(2);
    expect(isChangeTestState(JSON.parse(JSON.stringify(state())))).toBe(true);
    // Once: what else stands in the way does not go away faster by asking.
    await pass(1);
    expect(cancels()).toBe(2);
    host.ends = true;
    await pass(60);
    expect(cancels()).toBe(3);
    // It ended because it was told to, after it had hung.
    expect(entry(state(), FAST).unstarted!.reason).toBe(SILENT_WORKER);
  });

  test("keeps the reason that was seen when only the answer to its cancel was lost", async () => {
    for (const [worker, reason] of [
      ["ended", LOST_WORKER],
      ["hangs", SILENT_WORKER],
    ] as const) {
      const { host, pass, breaks, cancels, state } = change();
      await pass();
      await pass();
      host.ends = false;
      breaks(worker);
      await pass();
      if (worker === "hangs") await pass(120);
      expect(cancels()).toBe(1);
      host.cancelled = true;
      await pass(1);
      expect(entry(state(), FAST).unstarted).toMatchObject({ reason, cause: "runner-lost" });
    }
  });
});

describe("a runner that was lost after its tests had waited for hours", () => {
  const waitedFor = async (left: Partial<ReviewValidationResult>) => {
    const { host, pass, breaks, state } = change();
    host.results = { [FAST]: left, [SLOW]: left };
    let stop: Awaited<ReturnType<typeof pass>> | undefined;
    for (let round = 0; round < 40 && stop?.kind !== "no-capacity"; round += 1) {
      if (round % 4 === 2) breaks("ended", 60);
      stop = await pass(300);
    }
    return { stop, state: state() };
  };

  test("is named as the reason, not lack of room", async () => {
    const { stop, state } = await waitedFor(queued(7 * HOUR));
    expect(stop).toMatchObject({ kind: "no-capacity" });
    expect(state.runs).toHaveLength(2);
    expect(state.capacityStop!.cause).toBe("runner-lost");
    expect(state.capacityStop!.reason).toContain(LOST_WORKER);
    expect(state.capacityStop!.reason).not.toContain("no room");
    expect(changeTestHoldWords(state)!.because).toBe(
      "their runner was lost before they could start",
    );
  });

  test("a wait for the run's own other commands counts as no wait for the machine", async () => {
    const own = { status: "queued" as const, queuedMs: 7 * HOUR };
    const { state } = await waitedFor(own);
    expect(state.runs.length).toBeGreaterThan(2);
    expect(state.capacityStop!.cause).toBe("runner-lost");
    expect(entry(state, FAST).capacityWaitMs).toBeUndefined();
  });
});

describe("a failure beside a test that still waits for room", () => {
  const failed = { status: "failed" as const, exitCode: 1, startedAt: "2026-12-26T10:00:00.000Z" };

  test("ends the run after a minute, and is there for Fix while the other keeps its wait", async () => {
    const { host, pass, cancels, state } = change();
    await pass();
    host.results = { [FAST]: failed, [SLOW]: queued(FAILURE_WAIT_MS - 1) };
    expect(await pass()).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(0);
    host.results[SLOW] = queued(FAILURE_WAIT_MS);
    expect(await pass(1)).toEqual({ kind: "failures" });
    expect(cancels()).toBe(1);
    expect(entry(state(), FAST)).toMatchObject({ status: "failed" });
    expect(entry(state(), SLOW)).toMatchObject({
      status: "pending",
      attempts: 0,
      capacityWaitMs: FAILURE_WAIT_MS,
    });
    expect(isChangeTestState(JSON.parse(JSON.stringify(state())))).toBe(true);
    // Still so on the next look, without another run before Fix had its turn.
    expect(await pass(60)).toEqual({ kind: "failures" });
    expect(host.calls.filter((call) => call === "start_review_validation")).toHaveLength(1);
  });

  test("tells the run again when it did not hear that it should end", async () => {
    const { host, pass, cancels, state } = change();
    await pass();
    host.results = { [FAST]: failed, [SLOW]: queued(FAILURE_WAIT_MS) };
    host.ends = false;
    expect(await pass()).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(1);
    expect(isChangeTestState(JSON.parse(JSON.stringify(state())))).toBe(true);
    expect(await pass(5)).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(1);
    await pass(30);
    expect(cancels()).toBe(2);
    host.ends = true;
    expect(await pass(60)).toEqual({ kind: "failures" });
    expect(cancels()).toBe(3);
    expect(entry(state(), SLOW)).toMatchObject({ status: "pending", attempts: 0 });
  });

  test("is not told again on a state nobody could read anew", async () => {
    const { host, pass, cancels } = change();
    await pass();
    host.results = { [FAST]: failed, [SLOW]: queued(FAILURE_WAIT_MS) };
    host.ends = false;
    await pass();
    expect(cancels()).toBe(1);
    // It started meanwhile, while nobody got an answer.
    host.results[SLOW] = { status: "running", startedAt: failed.startedAt };
    host.ends = true;
    host.silent = "Command timed out";
    for (let count = 0; count < 3; count += 1) expect(await pass(60)).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(1);
    host.silent = undefined;
    expect(await pass(60)).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(1);
  });

  test("keeps the wait of a suite that was between two of its groups", async () => {
    const { host, pass, state } = change();
    await pass();
    const started = { startedAt: failed.startedAt, durationMs: 40 * SECOND };
    host.results = { [FAST]: failed, [SLOW]: queued(FAILURE_WAIT_MS, started) };
    // Once it ended nothing of its result says that it had been waiting.
    host.cut = {
      [SLOW]: { ...started, status: "incomplete", limitation: "Validation was cancelled" },
    };
    expect(await pass()).toEqual({ kind: "failures" });
    expect(entry(state(), SLOW)).toMatchObject({
      status: "pending",
      attempts: 0,
      capacityWaitMs: FAILURE_WAIT_MS,
    });
    expect(entry(state(), SLOW).machineProblem).toBeUndefined();
  });

  test("counts as well when an earlier run recorded it and the later one only waits", async () => {
    const { host, subject, pass, breaks, cancels, state } = change();
    await pass();
    // The suite was cut off with its runner, so it runs once more by itself.
    host.results = {
      [FAST]: failed,
      [SLOW]: {
        status: "incomplete",
        startedAt: failed.startedAt,
        durationMs: 5 * SECOND,
        limitation: "Validation was cancelled",
      },
    };
    breaks("ended", 60);
    expect(await pass()).toEqual({ kind: "waiting" });
    expect(entry(state(), FAST)).toMatchObject({ status: "failed" });
    await pass();
    expect(subject.run!.plan.commands.map(({ command }) => command)).toEqual([SLOW]);
    host.results = { [SLOW]: queued(FAILURE_WAIT_MS - 1) };
    expect(await pass()).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(1);
    host.results = { [SLOW]: queued(FAILURE_WAIT_MS) };
    expect(await pass(1)).toEqual({ kind: "failures" });
    expect(cancels()).toBe(2);
    expect(entry(state(), SLOW)).toMatchObject({
      status: "pending",
      capacityWaitMs: FAILURE_WAIT_MS,
    });
  });

  test("goes on while something runs, or has only just asked for its turn", async () => {
    const { host, pass, cancels } = change();
    await pass();
    host.results = { [FAST]: failed, [SLOW]: { status: "running", startedAt: failed.startedAt } };
    for (let count = 0; count < 3; count += 1) expect(await pass(600)).toEqual({ kind: "waiting" });
    host.results[SLOW] = queued(5 * SECOND);
    expect(await pass(1)).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(0);
  });

  test("tests that all wait go on waiting", async () => {
    const { host, pass, cancels } = change();
    await pass();
    host.results = {
      [FAST]: { status: "passed", exitCode: 0, startedAt: failed.startedAt },
      [SLOW]: queued(3 * HOUR),
    };
    expect(await pass(1)).toEqual({ kind: "waiting" });
    expect(cancels()).toBe(0);
  });

  test("comes first as well when the other reached the overall limit", async () => {
    const { host, pass, state } = change();
    await pass();
    host.results = {
      [FAST]: failed,
      [SLOW]: {
        status: "incomplete",
        capacityWaitMs: MAX_CAPACITY_WAIT_MS,
        limitation: "Host capacity wait expired; command did not run",
      },
    };
    expect(await pass(1)).toEqual({ kind: "failures" });
    expect(entry(state(), SLOW)).toMatchObject({ status: "pending" });
  });
});

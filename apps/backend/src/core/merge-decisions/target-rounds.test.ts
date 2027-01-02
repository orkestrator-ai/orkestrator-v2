/** One merge request brings the target branch in and tests it at most once. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  buildPipelineRecord,
  finishedTests,
  MergeHarness,
  sha,
  testItem,
} from "./merge-test-support.js";
import type { MergeCheckRecord, MergeOrigin } from "./record.js";
import { isMergeCheckRecord } from "./record.js";
import {
  mergeRounds,
  requestKey,
  roundFor,
  TARGET_MOVED_REPORT,
  TARGET_UNREAD_REPORT,
} from "./target-rounds.js";

let harness: MergeHarness;
beforeEach(() => {
  harness = new MergeHarness();
  harness.repo.affected = [{ from: sha("a"), file: "src/app.test.ts", via: "src/app.ts" }];
  targetMoves();
});
afterEach(() => harness.service.stop());

const MERGED = sha("c");
const AUTONOMOUS: MergeOrigin = {
  kind: "coordinator",
  projectId: "project",
  coordinatorId: "coordinator-1",
  mode: "autonomous",
  request: "autonomous",
};
/** The target branch gets a commit with something the pull request uses. */
function targetMoves(commit = sha("f")) {
  harness.target = commit;
  harness.changes = {
    ...harness.changes,
    targetHead: commit,
    changedFiles: ["src/shared.ts"],
    used: { file: "src/shared.ts", use: "imported", by: "src/app.ts" },
  };
}
const merges = () => harness.calls.filter((call) => call.startsWith("merge ")).length;

/** The first round: the target branch comes in and the affected tests pass. */
async function firstRound() {
  expect(await harness.decide()).toMatchObject({ kind: "testing" });
  expect(await harness.finishCheck()).toMatchObject({ outcome: "passed", headSha: MERGED });
  harness.monitored = MERGED;
  expect(merges()).toBe(1);
}

describe("after the target branch came in and the tests passed", () => {
  test("a target branch that moves on starts no other round, and the report says so", async () => {
    await firstRound();
    for (const commit of [sha("1"), sha("2"), sha("3")]) {
      targetMoves(commit);
      expect(await harness.decide(MERGED)).toEqual({
        kind: "ready",
        report: [TARGET_MOVED_REPORT],
      });
    }
    expect(merges()).toBe(1);
    expect(harness.check).toMatchObject({ round: 1 });
  });

  test("one that did not move is not reported as moved", async () => {
    await firstRound();
    expect(await harness.decide(MERGED)).toEqual({ kind: "ready", report: [] });
  });

  test("one that cannot be read starts no round either, and the report says that", async () => {
    await firstRound();
    harness.targetError = new Error("offline");
    expect(await harness.decide(MERGED)).toEqual({
      kind: "ready",
      report: [TARGET_UNREAD_REPORT],
    });
    expect(merges()).toBe(1);
  });

  test("a later commit is tested, without the target branch again", async () => {
    await firstRound();
    const fix = sha("d");
    harness.contained.add(`${fix} ${MERGED}`);
    harness.monitored = fix;
    targetMoves(sha("1"));
    expect(await harness.decide(fix)).toEqual({
      kind: "testing",
      reason: "The pull request has commits the pipeline did not test.",
    });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed", headSha: fix });
    expect(await harness.decide(fix)).toEqual({ kind: "ready", report: [TARGET_MOVED_REPORT] });
    expect(merges()).toBe(1);
  });

  test("new results of the pipeline do not bring the round back", async () => {
    await firstRound();
    harness.pipelines = [
      buildPipelineRecord({
        id: "pipeline-2",
        changeTests: finishedTests([testItem("src/app.test.ts", { headRef: MERGED })], {
          headRef: MERGED,
        }),
      }),
    ];
    targetMoves(sha("1"));
    expect(await harness.decide(MERGED)).toEqual({ kind: "ready", report: [TARGET_MOVED_REPORT] });
  });

  test("a merge somebody took back does not count", async () => {
    await firstRound();
    const other = sha("d");
    harness.monitored = other;
    harness.branchTip = other;
    await harness.decide(other);
    await harness.finishCheck();
    targetMoves(sha("1"));
    expect(await harness.decide(other)).toMatchObject({
      kind: "testing",
      reason: expect.stringContaining("It is merged in"),
    });
  });

  test("a new request may test the target branch again", async () => {
    await firstRound();
    targetMoves(sha("1"));
    const enabledAt = "2026-12-26T11:00:00.000Z";
    harness.environment.autoMergeEnabledAt = enabledAt;
    harness.origin = { kind: "auto-merge", enabledAt };
    harness.merged = sha("e");
    expect(await harness.decide(MERGED)).toMatchObject({ kind: "testing" });
    expect(await harness.finishCheck()).toMatchObject({ outcome: "passed", headSha: sha("e") });
    expect(merges()).toBe(2);
    targetMoves(sha("2"));
    expect(await harness.decide(sha("e"))).toMatchObject({ kind: "ready" });
  });

  test("a pull request that merges into another branch now is compared with that one", async () => {
    harness.authorizedMerge = "autonomous";
    harness.coordinator = { projectId: "project", lifecycleState: "ready", conversations: [] };
    // Its name stays the same, whichever branch the pull request merges into.
    harness.origin = AUTONOMOUS;
    await firstRound();
    targetMoves(sha("1"));
    expect(await harness.decide(MERGED, "release")).toMatchObject({
      kind: "testing",
      reason: expect.stringContaining("It is merged in"),
    });
    harness.pull = { ...harness.pull!, baseBranch: "release" };
    harness.merged = sha("e");
    expect(await harness.finishCheck()).toMatchObject({
      outcome: "passed",
      headSha: sha("e"),
      targetRounds: [
        { request: requestKey(AUTONOMOUS), targetBranch: "main", headSha: MERGED },
        { request: requestKey(AUTONOMOUS), targetBranch: "release", headSha: sha("e") },
      ],
    });
    expect(merges()).toBe(2);
    targetMoves(sha("2"));
    expect(await harness.decide(sha("e"), "release")).toEqual({
      kind: "ready",
      report: [TARGET_MOVED_REPORT],
    });
  });

  test("a request that joins while the check looks at the workspace keeps its round", async () => {
    harness.repo.nextOutcomes.set("src/app.test.ts", ["failed", "passed"]);
    await harness.decide();
    for (let count = 0; !harness.check?.aloneId && count < 10; count += 1)
      await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({ status: "running", headSha: MERGED });
    harness.monitored = MERGED;
    const first = harness.origin;
    harness.busy = true;
    harness.whileBusy = async () => {
      harness.whileBusy = () => {};
      harness.origin = AUTONOMOUS;
      expect(await harness.decide(MERGED)).toMatchObject({ kind: "testing" });
    };
    await harness.service.pass("env-1");
    expect(harness.check).toMatchObject({
      waitsFor: expect.stringContaining("An agent is working"),
      origin: AUTONOMOUS,
    });
    expect(harness.check!.targetRounds?.map(({ request }) => request)).toEqual([
      requestKey(first)!,
      requestKey(AUTONOMOUS)!,
    ]);
    harness.busy = false;
    await harness.finishCheck();
    targetMoves(sha("1"));
    expect(await harness.decide(MERGED)).toMatchObject({
      kind: "ready",
      report: expect.arrayContaining([TARGET_MOVED_REPORT]),
    });
    expect(merges()).toBe(1);
  });

  test("a request that joined the running tests had its round with them", async () => {
    await harness.decide();
    harness.repo.holdRuns = true;
    await harness.service.pass("env-1");
    harness.authorizedMerge = "autonomous";
    harness.origin = AUTONOMOUS;
    expect(await harness.decide(MERGED)).toMatchObject({ kind: "testing" });
    harness.repo.holdRuns = false;
    await harness.finishCheck();
    targetMoves(sha("1"));
    expect(await harness.decide(MERGED)).toEqual({ kind: "ready", report: [TARGET_MOVED_REPORT] });
    expect(harness.check!.targetRounds).toHaveLength(2);
  });
});

test("another machine's request is limited by its name, and not without one", async () => {
  for (const request of ["coordinator-1:2026-12-26T09:00:00.000Z", undefined]) {
    harness = new MergeHarness();
    targetMoves();
    harness.origin = {
      kind: "remote-coordinator",
      at: new Date(harness.now).toISOString(),
      ...(request ? { request } : {}),
    };
    await firstRound();
    targetMoves(sha("1"));
    harness.merged = sha("e");
    // Asked again a minute later, as the same request.
    harness.origin = { ...harness.origin, at: new Date(harness.now + 60_000).toISOString() };
    expect(await harness.decide(MERGED)).toMatchObject(
      request
        ? { kind: "ready", report: [TARGET_MOVED_REPORT] }
        : { kind: "testing", reason: expect.stringContaining("It is merged in") },
    );
    harness.service.stop();
  }
});

test("the keys tell requests apart, and a record keeps a bounded list", () => {
  const coordinator = {
    kind: "coordinator",
    projectId: "p",
    coordinatorId: "c",
    mode: "on-request",
  } as const;
  const origins: MergeOrigin[] = [
    { kind: "auto-merge", enabledAt: "1" },
    { ...coordinator, request: "1" },
    { ...coordinator, request: "2" },
    { kind: "remote-coordinator", at: "1", request: "c:1" },
  ];
  expect(new Set(origins.map(requestKey)).size).toBe(origins.length);
  expect(requestKey(coordinator)).toBeUndefined();
  const rounds = Array.from({ length: 30 }, (_, index) => ({
    request: `auto-merge:${index}`,
    targetBranch: "main",
    headSha: MERGED,
  }));
  const kept = mergeRounds(rounds, rounds.slice(-2));
  expect(kept).toHaveLength(20);
  expect(roundFor(kept, { kind: "auto-merge", enabledAt: "29" }, "main")).toEqual(rounds[29]);
  expect(roundFor(kept, { kind: "auto-merge", enabledAt: "1" }, "main")).toBeUndefined();
  expect(roundFor(kept, { kind: "auto-merge", enabledAt: "29" }, "release")).toBeUndefined();
  const moved = { ...rounds[29]!, targetBranch: "release" };
  expect(mergeRounds([rounds[29]!], [moved, moved])).toEqual([rounds[29]!, moved]);
});

test("a stored record with a malformed new field is not read", async () => {
  await firstRound();
  const record = harness.check as MergeCheckRecord;
  expect(isMergeCheckRecord(record)).toBe(true);
  const ticket = (passages: unknown) => ({
    ticketChecks: {
      commands: [],
      refused: [],
      notRunnable: [],
      quoted: [{ text: "Run the full suite.", passages }],
    },
  });
  const held = ticket([{ text: "- Run the full suite.", intro: "For every change:" }]);
  expect(isMergeCheckRecord({ ...record, ...held })).toBe(true);
  for (const change of [
    { targetRounds: [{ request: "", targetBranch: "main", headSha: MERGED }] },
    { targetRounds: [{ request: "auto-merge:1", targetBranch: "main", headSha: "short" }] },
    { targetRounds: [{ request: "auto-merge:1", headSha: MERGED }] },
    { spared: "yes" },
    { checksCanSpare: false },
    { unexplained: ["src/app.test.ts"] },
    { unexplained: [[]] },
    { waitsFor: 5 },
    { runIds: [1] },
    ticket("Run the full suite."),
    ticket([{ intro: "For every change:" }]),
    { origin: { kind: "remote-coordinator", at: "1", request: 5 } },
  ])
    expect(isMergeCheckRecord({ ...record, ...change })).toBe(false);
});

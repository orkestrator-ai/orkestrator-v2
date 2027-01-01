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

  test("a request that joined the running tests had its round with them", async () => {
    await harness.decide();
    harness.repo.holdRuns = true;
    await harness.service.pass("env-1");
    harness.authorizedMerge = "autonomous";
    harness.origin = {
      kind: "coordinator",
      projectId: "project",
      coordinatorId: "coordinator-1",
      mode: "autonomous",
      request: "autonomous",
    };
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
    headSha: MERGED,
  }));
  const kept = mergeRounds(rounds, rounds.slice(-2));
  expect(kept).toHaveLength(20);
  expect(roundFor(kept, { kind: "auto-merge", enabledAt: "29" })).toEqual(rounds[29]);
  expect(roundFor(kept, { kind: "auto-merge", enabledAt: "1" })).toBeUndefined();
});

test("a stored record with a malformed new field is not read", async () => {
  await firstRound();
  const record = harness.check as MergeCheckRecord;
  expect(isMergeCheckRecord(record)).toBe(true);
  for (const change of [
    { targetRounds: [{ request: "", headSha: MERGED }] },
    { targetRounds: [{ request: "auto-merge:1", headSha: "short" }] },
    { spared: "yes" },
    { owesFailures: false },
    { waitsFor: 5 },
    { runIds: [1] },
    { origin: { kind: "remote-coordinator", at: "1", request: 5 } },
  ])
    expect(isMergeCheckRecord({ ...record, ...change })).toBe(false);
});

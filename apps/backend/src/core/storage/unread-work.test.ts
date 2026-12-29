/**
 * When a success replaces an unread failure, on a real store: the same tab or
 * the same source, once it is proven, and nothing else.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FailureReason } from "@orkestrator/protocol/failure-reasons";
import type {
  AgentActivityCompletionOutcome,
  AgentActivitySource,
  Environment,
} from "../models.js";
import { createEnvironment, StorageService } from "./service.js";
import {
  attributeUnreadWork,
  MAX_UNREAD_SESSION_KEYS,
  newestUnreadEnvironmentFailure,
  unreadEnvironmentFailures,
} from "./unread-work.js";

let root: string;
let storage: StorageService;
let id: string;
let clock: number;
const rung = mock();

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "ork-unread-work-"));
  storage = new StorageService(root);
  await storage.init();
  id = (await storage.addEnvironment(createEnvironment("project-1"))).id;
  clock = Date.now();
  rung.mockClear();
  storage.addEnvironmentAttentionListener(rung);
});

afterEach(async () => {
  storage.close();
  await fs.rm(root, { recursive: true, force: true });
});

const next = () => new Date((clock += 1_000)).toISOString();
const read = async () => (await storage.getEnvironment(id))!;

type Reason = Parameters<StorageService["recordEnvironmentSessionCompletion"]>[2];
const turn = (tab: string | undefined, reason: Reason, stopped = false) =>
  storage.recordEnvironmentSessionCompletion(id, next(), reason, undefined, tab, { stopped });

/** One working-to-idle edge of a source. */
async function run(
  source: Exclude<AgentActivitySource, "frontend">,
  completionOutcome?: AgentActivityCompletionOutcome,
  completedWork?: string[],
) {
  await storage.setEnvironmentAgentActivity(id, "working", next(), source);
  return storage.setEnvironmentAgentActivity(id, "idle", next(), source, undefined, false, {
    completionOutcome,
    completedWork,
  });
}

describe("a tab", () => {
  test("replaces its own failure with a finish, which rings nothing more", async () => {
    await turn("one", "agent_failed");
    expect(rung).toHaveBeenCalledTimes(1);
    const { activityAt } = (await turn("one", "agent_finished")).unreadSessionEntries![0]!;
    expect(await read()).toMatchObject({
      hasUnreadWork: true,
      unreadReason: "agent_finished",
      unreadSessionEntries: [{ sessionKey: "one", reason: "agent_finished", activityAt }],
    });
    expect(rung).toHaveBeenCalledTimes(1);
    // Failing again is a new failure, with its own time and notification.
    await turn("one", "agent_failed");
    const again = await read();
    expect(again.unreadReason).toBe("agent_failed");
    expect(again.unreadSessionEntries![0]!.activityAt).not.toBe(activityAt);
    expect(rung).toHaveBeenCalledTimes(2);
  });

  test("leaves another tab's failure and the environment's, times included", async () => {
    await turn("one", "agent_failed");
    await run("multi-review", "failed");
    const before = await read();
    await turn("two", "agent_finished");
    const after = await read();
    expect(after.unreadReason).toBe("agent_failed");
    expect(after.unreadSessionEntries![0]).toEqual(before.unreadSessionEntries![0]!);
    expect(after.unreadEnvironmentFailureAt).toBe(before.unreadEnvironmentFailureAt);
    // Reading one of them leaves the other.
    await storage.setEnvironmentUnread(id, false, undefined, ["one"]);
    expect(await read()).toMatchObject({
      unreadReason: "agent_failed",
      unreadEnvironmentFailureAt: before.unreadEnvironmentFailureAt,
    });
  });

  test("keeps its failure through stopped turns, without making it look new", async () => {
    const failed = (await turn("one", "agent_failed")).unreadSessionEntries;
    await turn("one", "agent_finished", true);
    await turn("one", "agent_finished", true);
    expect((await read()).unreadSessionEntries).toEqual(failed);
    expect(rung).toHaveBeenCalledTimes(1);
    // A stopped turn with nothing failed before it is an ordinary finish.
    await turn("two", "agent_finished", true);
    expect((await read()).unreadSessionEntries![1]).toMatchObject({ reason: "agent_finished" });
  });
});

describe("why it failed", () => {
  const fail = (tab: string, failureReason?: FailureReason) =>
    storage.recordEnvironmentSessionCompletion(id, next(), "agent_failed", undefined, tab, {
      failureReason,
    });
  const entry = async () => (await read()).unreadSessionEntries![0]!;

  test("is kept on the tab's mark and named in its announcement", async () => {
    await fail("one", "usage-limit");
    expect(await entry()).toMatchObject({ reason: "agent_failed", failureReason: "usage-limit" });
    expect(rung.mock.calls[0]![0]).toMatchObject({ failureReason: "usage-limit" });
    // A newer failure with no known cause does not keep the old one's.
    await fail("one");
    expect(await entry()).not.toHaveProperty("failureReason");
    expect(rung.mock.calls[1]![0]).not.toHaveProperty("failureReason");
  });

  test("outlives a question and a stopped turn, and leaves with the failure", async () => {
    await fail("one", "network-problem");
    await turn("one", "agent_waiting");
    expect(await entry()).toMatchObject({ reason: "agent_waiting" });
    await turn("one", "agent_finished", true);
    expect(await entry()).toMatchObject({
      reason: "agent_failed",
      failureReason: "network-problem",
    });
    await turn("one", "agent_finished");
    expect(await entry()).toMatchObject({ reason: "agent_finished" });
    expect(await entry()).not.toHaveProperty("failureReason");
  });

  test("belongs to each source's own failure", async () => {
    for (const [source, failureReason] of [
      ["build-pipeline", "step-verify"],
      ["multi-review", "review:tests-failed"],
    ] as const) {
      await storage.setEnvironmentAgentActivity(id, "working", next(), source);
      await storage.setEnvironmentAgentActivity(id, "idle", next(), source, undefined, false, {
        completionOutcome: "failed",
        failureReason,
      });
    }
    expect(unreadEnvironmentFailures(await read())).toMatchObject([
      { source: "build-pipeline", reason: "step-verify" },
      { source: "multi-review", reason: "review:tests-failed" },
    ]);
    expect(newestUnreadEnvironmentFailure(await read())?.reason).toBe("review:tests-failed");
    await run("multi-review", "succeeded");
    expect(newestUnreadEnvironmentFailure(await read())?.reason).toBe("step-verify");
  });

  test("interruptions stay unread on every tab but are announced once", async () => {
    await fail("one", "interrupted-update");
    await fail("two", "interrupted-update");
    expect((await read()).unreadSessionEntries).toMatchObject([
      { failureReason: "interrupted-update" },
      { failureReason: "interrupted-update" },
    ]);
    expect(rung).toHaveBeenCalledTimes(1);
    // A real failure beside them still rings.
    await fail("three", "connection-lost");
    expect(rung).toHaveBeenCalledTimes(2);
  });
});

describe("a source", () => {
  for (const source of ["build-pipeline", "graph-run", "multi-review"] as const) {
    test(`${source} replaces its own failure once it says nothing of it is still failed`, async () => {
      const failedAt = (await run(source, "failed")).unreadEnvironmentFailureAt;
      expect(failedAt).toBeString();
      expect(rung).toHaveBeenCalledTimes(1);
      // An ordinary finish: something of the source may still be failed.
      expect(await run(source)).toMatchObject({
        unreadReason: "agent_failed",
        unreadEnvironmentFailureAt: failedAt,
      });
      expect(await run(source, "none")).toMatchObject({ unreadReason: "agent_failed" });
      const done = await run(source, "succeeded");
      expect(done).toMatchObject({
        unreadReason: "agent_finished",
        unreadEnvironmentReason: "agent_finished",
        unreadEnvironmentFinishedAt: done.lastActivityAt,
      });
      expect(done.unreadEnvironmentFailureAt).toBeUndefined();
      expect(done.unreadEnvironmentFailures).toBeUndefined();
      expect(rung).toHaveBeenCalledTimes(1);
      await run(source, "failed");
      expect(rung).toHaveBeenCalledTimes(2);
    });
  }

  test("never replaces another source's, whichever failed last", async () => {
    await run("build-pipeline", "failed");
    const reviewAt = (await run("multi-review", "failed")).unreadEnvironmentFailureAt;
    expect(await run("build-pipeline", "succeeded")).toMatchObject({
      unreadReason: "agent_failed",
      unreadEnvironmentFailureAt: reviewAt,
      unreadEnvironmentFailures: [{ source: "multi-review", at: reviewAt }],
    });
    expect((await run("multi-review", "succeeded")).unreadReason).toBe("agent_finished");
  });

  test("the newest remaining failure's own time is what is shown", async () => {
    const pipelineAt = (await run("build-pipeline", "failed")).unreadEnvironmentFailureAt;
    expect(newestUnreadEnvironmentFailure(await run("multi-review", "failed"))?.source).toBe(
      "multi-review",
    );
    const kept = await run("multi-review", "succeeded");
    expect(kept).toMatchObject({
      unreadReason: "agent_failed",
      unreadEnvironmentFailureAt: pipelineAt,
    });
    expect(newestUnreadEnvironmentFailure(kept)?.source).toBe("build-pipeline");
  });

  test("a terminal that finished, or a failure without a source, settles nothing", async () => {
    const failedAt = (await run("build-pipeline", "failed")).unreadEnvironmentFailureAt;
    await storage.recordEnvironmentCompletion(id, next());
    expect(await read()).toMatchObject({
      unreadReason: "agent_failed",
      unreadEnvironmentFailureAt: failedAt,
    });
    await storage.setEnvironmentUnread(id, false);
    await turn(undefined, "agent_failed");
    for (const source of ["build-pipeline", "graph-run", "multi-review"] as const) {
      expect((await run(source, "succeeded")).unreadReason).toBe("agent_failed");
    }
  });

  test("a wait covers a failure, and the next finish shows it again without ringing", async () => {
    const failedAt = (await run("graph-run", "failed")).unreadEnvironmentFailureAt;
    await storage.recordEnvironmentAgentAttention(id, ["question"], next(), "agent_question");
    expect(await read()).toMatchObject({
      unreadReason: "agent_question",
      unreadEnvironmentFailureAt: failedAt,
    });
    const rings = rung.mock.calls.length;
    expect(await run("build-pipeline", "succeeded")).toMatchObject({
      unreadReason: "agent_failed",
      unreadEnvironmentFailureAt: failedAt,
    });
    expect(rung).toHaveBeenCalledTimes(rings);
    await storage.setEnvironmentUnread(id, false);
    expect((await read()).unreadEnvironmentFailureAt).toBeUndefined();
  });

  for (const [source, own] of [
    [
      "build-pipeline",
      (tab: string) => [`${tab}build-pipeline-session:w1:w1:build:0:a`, "w1:build:0:a"],
    ],
    ["graph-run", (tab: string) => [`${tab}graph-run-session:w1:build#1.1`, "graph:w1:build#1.1"]],
    [
      "multi-review",
      (tab: string) => [
        `${tab}multi-review-fix:w1`,
        `${tab}multi-review-fix:w1:launch`,
        `${tab}multi-review-review:w1:provider`,
        "multi-review:w1:interactive",
      ],
    ],
  ] as const) {
    test(`${source} takes only the tabs its completed work ran, also beside a failed sibling`, async () => {
      const tab = `env-${id}:`;
      // Another piece of the work, and keys that merely hold the same id.
      const others = [
        `${tab}build-pipeline-session:w2:w2:build:0:w1`,
        `${tab}graph-run-session:w2:w1`,
        `${tab}multi-review-fix:w2:w1`,
        "worker:w1:build",
        `${tab}w1`,
        "w1",
      ];
      for (const key of [...own(tab), ...others]) await turn(key, "agent_failed");
      const failedAt = (await run(source, "failed")).unreadEnvironmentFailureAt;
      expect(await run(source, undefined, ["w1"])).toMatchObject({
        unreadReason: "agent_failed",
        unreadSessionKeys: others,
        unreadEnvironmentFailureAt: failedAt,
      });
    });
  }

  test("does not take the tabs another source's work ran under the same id", async () => {
    const keys = ["multi-review:w1:fix", "graph:w1:build"];
    for (const key of keys) await turn(key, "agent_failed");
    expect((await run("build-pipeline", "succeeded", ["w1"])).unreadSessionKeys).toEqual(keys);
  });

  test("work that ended well while a sibling failed takes its own tabs' failures", async () => {
    await turn("w1:build:0:a", "agent_failed");
    const failed = await run("build-pipeline", "failed", ["w1"]);
    expect(failed.unreadSessionEntries).toBeUndefined();
    expect(failed.unreadReason).toBe("agent_failed");
  });
});

describe("records an older backend wrote", () => {
  const at = "2026-12-17T10:00:00.000Z";
  const legacy = (extra: Partial<Environment>): Environment => ({
    ...createEnvironment("project-1"),
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadEnvironmentReason: "agent_failed",
    unreadEnvironmentFailureAt: at,
    ...extra,
  });

  test("one failure, with the source when it says one", () => {
    expect(unreadEnvironmentFailures(legacy({}))).toEqual([{ at }]);
    expect(
      unreadEnvironmentFailures(legacy({ unreadEnvironmentFailureSource: "build-pipeline" })),
    ).toEqual([{ source: "build-pipeline", at }]);
  });

  test("a list it left behind is ignored once it wrote a newer failure", () => {
    const stale = [{ source: "graph-run" as const, at: "2026-12-16T10:00:00.000Z" }];
    expect(unreadEnvironmentFailures(legacy({ unreadEnvironmentFailures: stale }))).toEqual([
      { at },
    ]);
    expect(
      unreadEnvironmentFailures(
        legacy({
          unreadEnvironmentReason: "agent_finished",
          unreadEnvironmentFailureAt: undefined,
          unreadEnvironmentFailures: stale,
        }),
      ),
    ).toEqual([]);
  });

  test("past the attribution cap a tab's work still leaves the failures alone", () => {
    const environment = legacy({
      unreadSessionEntries: Array.from({ length: MAX_UNREAD_SESSION_KEYS }, (_, index) => ({
        sessionKey: `tab-${index}`,
        reason: "agent_finished" as const,
        activityAt: at,
      })),
    });
    attributeUnreadWork(environment, { reason: "agent_finished", sessionKey: "one-more" });
    expect(environment).toMatchObject({
      unreadSessionOverflow: true,
      unreadReason: "agent_failed",
      unreadEnvironmentFailureAt: at,
    });
  });
});

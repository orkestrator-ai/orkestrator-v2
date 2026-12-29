/**
 * The one-time correction of failures an older backend kept after a success,
 * over a real store holding the records that backend left.
 */
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { environmentAttentionItems } from "@orkestrator/protocol/attention-list";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toNodeEnvironmentSummary } from "@orkestrator/protocol/node-summaries";
import type {
  Environment,
  PersistedBuildPipeline,
  PersistedNativeAgentSession,
} from "../models.js";
import { createEnvironment, StorageService } from "../storage/service.js";
import { StoredFailureCorrection } from "./stored-failure-correction.js";

const FAILED_AT = "2026-12-17T10:00:00.000Z";
const LATER = "2026-12-17T11:00:00.000Z";
const LAST_ACTIVITY = "2026-12-17T12:00:00.000Z";

let root: string;
let storage: StorageService;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(tmpdir(), "ork-failure-correction-"));
  storage = new StorageService(root);
  await storage.init();
});

afterEach(async () => {
  mock.restore();
  storage.close();
  await fs.rm(root, { recursive: true, force: true });
});

const announced = (requestId: string) =>
  JSON.stringify(["native-turn", "session", "provider-1", requestId]);

/** An environment as the older backend left it. */
async function environment(id: string, fields: Partial<Environment>) {
  await storage.addEnvironment({
    ...createEnvironment("project-1"),
    id,
    status: "running",
    lastActivityAt: LAST_ACTIVITY,
    hasUnreadWork: true,
    unreadReason: "agent_failed",
    unreadRevision: 4,
    ...fields,
  });
}

const TAB = "env-e1:tab-1";

/** A tab whose first turn failed; its entry's time was moved by a later turn. */
const tabFailure = (sessionKey = TAB): Partial<Environment> => ({
  unreadSessionKeys: [sessionKey],
  unreadSessionEntries: [{ sessionKey, reason: "agent_failed", activityAt: LAST_ACTIVITY }],
  agentAttentionKeys: [announced("req-1"), announced("req-2")],
});

const pipelineFailure: Partial<Environment> = {
  unreadEnvironmentReason: "agent_failed",
  unreadEnvironmentFailureAt: FAILED_AT,
  unreadEnvironmentFailureSource: "build-pipeline",
};

const session = (fields: Partial<PersistedNativeAgentSession> = {}) =>
  ({
    version: 1,
    key: "session",
    environmentId: "e1",
    agent: "claude",
    logicalSessionKey: TAB,
    providerSessionId: "provider-1",
    dispatchedRequestIds: ["req-1", "req-2"],
    turnOutcomes: [
      { requestId: "req-1", outcome: "failed", observedAt: FAILED_AT },
      { requestId: "req-2", outcome: "completed", observedAt: LATER },
    ],
    activityTurn: { providerSessionId: "provider-1", requestId: "req-2", state: "settled" },
    ...fields,
  }) as PersistedNativeAgentSession;

const pipeline = (id: string, phase: string, fields: Partial<PersistedBuildPipeline> = {}) =>
  ({
    id,
    projectId: "project-1",
    environmentId: "e1",
    revision: 1,
    updatedAt: LAST_ACTIVITY,
    activityEndedAt: LATER,
    snapshot: {
      id,
      taskId: "task",
      projectId: "project-1",
      environmentId: "e1",
      environmentType: "local",
      agentType: "claude",
      phase,
      sessions: [],
      currentSessionIndex: -1,
      iteration: 0,
      maxIterations: 3,
      createdAt: FAILED_AT,
      backendRevision: 1,
      controller: "backend",
      taskTitle: "Task",
      taskSnapshot: {
        title: "Task",
        description: "",
        acceptanceCriteria: "",
        comments: [],
        images: [],
      },
    },
    ...fields,
  }) as unknown as PersistedBuildPipeline;

async function correct({
  sessions = [],
  pipelines = [],
}: {
  sessions?: PersistedNativeAgentSession[];
  pipelines?: PersistedBuildPipeline[];
} = {}) {
  spyOn(storage, "readNativeAgentSessionsSnapshot").mockResolvedValue(sessions);
  spyOn(storage, "listBuildPipelinesForEnvironment").mockResolvedValue(pipelines);
  await new StoredFailureCorrection(storage).run();
  return (await storage.getEnvironment("e1"))!;
}

/** What another machine reads for its row and its attention list. */
const summary = (record: Environment) =>
  toNodeEnvironmentSummary("bk_test" as BackendId, { ...record })!;
const failuresShown = (record: Environment) =>
  environmentAttentionItems(summary(record)).failedTurns.length;

describe("a failure whose later success is recorded", () => {
  test("a tab's becomes an unread finish, on every machine, ringing nothing", async () => {
    await environment("e1", tabFailure());
    const before = (await storage.getEnvironment("e1"))!;
    expect(summary(before).alertTabs).toEqual([
      { tabId: "tab-1", reason: "agent_failed", activityAt: LAST_ACTIVITY },
    ]);
    expect(failuresShown(before)).toBe(1);
    const rung = mock();
    storage.addEnvironmentAttentionListener(rung);
    const changes: string[] = [];
    storage.addResourceChangeListener((change) => {
      changes.push(`${change.resource}:${change.id}`);
    });
    const after = await correct({ sessions: [session()] });
    expect(after).toMatchObject({
      hasUnreadWork: true,
      unreadReason: "agent_finished",
      unreadSessionEntries: [{ sessionKey: TAB, reason: "agent_finished" }],
      lastActivityAt: LAST_ACTIVITY,
      // Connected machines re-read a row when this moves.
      unreadRevision: 5,
    });
    expect(summary(after)).not.toHaveProperty("alertTabs");
    expect(summary(after).finishedTabs).toEqual([{ tabId: "tab-1", activityAt: LAST_ACTIVITY }]);
    expect(failuresShown(after)).toBe(0);
    expect(changes).toContain("environment:e1");
    expect(rung).not.toHaveBeenCalled();
  });

  test("a pipeline's does too, with its workers' tabs", async () => {
    const worker = "env-e1:build-pipeline-session:p1:p1:build:0:first";
    await environment("e1", {
      ...pipelineFailure,
      unreadSessionKeys: [worker],
      unreadSessionEntries: [{ sessionKey: worker, reason: "agent_failed", activityAt: FAILED_AT }],
    });
    const after = await correct({ pipelines: [pipeline("p1", "complete")] });
    expect(after).toMatchObject({
      unreadReason: "agent_finished",
      unreadEnvironmentReason: "agent_finished",
      unreadEnvironmentFinishedAt: LATER,
      lastActivityAt: LAST_ACTIVITY,
    });
    expect(failuresShown(after)).toBe(0);
  });

  test("a completed pipeline's workers' do while another pipeline is still failed", async () => {
    const worker = (id: string) => `env-e1:build-pipeline-session:${id}:${id}:build:0:first`;
    // Keys that only mention the pipeline are not its workers.
    const kept = [worker("p2"), "p1", "multi-review:p1:fix"];
    await environment("e1", {
      ...pipelineFailure,
      unreadSessionKeys: [worker("p1"), ...kept],
      unreadSessionEntries: [worker("p1"), ...kept].map((sessionKey) => ({
        sessionKey,
        reason: "agent_failed" as const,
        activityAt: FAILED_AT,
      })),
    });
    const after = await correct({
      pipelines: [pipeline("p1", "complete"), pipeline("p2", "failed")],
    });
    expect(after.unreadSessionEntries!.map(({ reason }) => reason)).toEqual([
      "agent_finished",
      "agent_failed",
      "agent_failed",
      "agent_failed",
    ]);
    expect(after.unreadEnvironmentFailureAt).toBe(FAILED_AT);
  });
});

describe("a failure without that proof is kept", () => {
  const { turnOutcomes } = session();
  const goal = { statusReason: "continuation-failed" } as PersistedNativeAgentSession["goal"];
  for (const [label, sessions] of [
    ["the session is gone", []],
    ["the newest turn has no recorded end", [session({ turnOutcomes: turnOutcomes!.slice(0, 1) })]],
    ["a later turn was sent", [session({ dispatchedRequestIds: ["req-1", "req-2", "req-3"] })]],
    ["the newest turn was stopped", [session({ interruptedRequestIds: ["req-2"] })]],
    ["no earlier turn is recorded as failed", [session({ turnOutcomes: turnOutcomes!.slice(1) })]],
    ["the agent's recorded ends cannot be believed", [session({ agent: "pi" })]],
    ["a goal failed to go on after it", [session({ goal })]],
    [
      "a turn is running",
      [session({ activityTurn: { providerSessionId: "provider-1", state: "active" } })],
    ],
    ["two agents used the tab", [session(), session({ key: "other", agent: "codex" })]],
    ["another tab succeeded", [session({ logicalSessionKey: "env-e1:tab-2" })]],
  ] as const) {
    test(`a tab's: ${label}`, async () => {
      await environment("e1", tabFailure());
      const before = await storage.getEnvironment("e1");
      expect(await correct({ sessions: [...sessions] })).toEqual(before!);
    });
  }

  for (const [label, fields, pipelines] of [
    ["one is still failed", {}, [pipeline("p1", "complete"), pipeline("p2", "failed")]],
    ["the success came first", {}, [pipeline("p1", "complete", { activityEndedAt: FAILED_AT })]],
    [
      "the end has no recorded time",
      {},
      [pipeline("p1", "complete", { activityEndedAt: undefined })],
    ],
    [
      "nothing says a pipeline failed",
      { unreadEnvironmentFailureSource: undefined },
      [pipeline("p1", "complete")],
    ],
  ] as const) {
    test(`a pipeline's: ${label}`, async () => {
      await environment("e1", { ...pipelineFailure, ...fields });
      const before = await storage.getEnvironment("e1");
      expect(await correct({ pipelines: [...pipelines] })).toEqual(before!);
    });
  }

  test("one that failed again while the records were read", async () => {
    await environment("e1", tabFailure());
    spyOn(storage, "readNativeAgentSessionsSnapshot").mockResolvedValue([session()]);
    spyOn(storage, "listBuildPipelinesForEnvironment").mockImplementation(async () => {
      await storage.recordEnvironmentSessionCompletion(
        "e1",
        new Date().toISOString(),
        "agent_failed",
        announced("req-3"),
        TAB,
      );
      return [];
    });
    await new StoredFailureCorrection(storage).run();
    expect((await storage.getEnvironment("e1"))!.unreadReason).toBe("agent_failed");
  });
});

describe("running it", () => {
  test("happens once per data directory", async () => {
    await environment("e1", {});
    await correct();
    await environment("e2", tabFailure());
    await new StoredFailureCorrection(storage).run();
    storage.close();
    storage = new StorageService(root);
    await storage.init();
    const read = spyOn(storage, "readEnvironmentsSnapshot");
    await new StoredFailureCorrection(storage).run();
    expect(read).not.toHaveBeenCalled();
  });

  test("reads only each environment's own pipelines, and stops between environments", async () => {
    for (let index = 1; index <= 20; index += 1) await environment(`e${index}`, pipelineFailure);
    await environment("read", { hasUnreadWork: false, unreadReason: undefined });
    const all = spyOn(storage, "listAllBuildPipelines");
    const sessions = spyOn(storage, "readNativeAgentSessionsSnapshot");
    const correction = new StoredFailureCorrection(storage);
    const own = spyOn(storage, "listBuildPipelinesForEnvironment").mockResolvedValue([]);
    // Startup's own work gets a turn between two environments, proof or none.
    const atTurn: number[] = [];
    const watch = () => {
      atTurn.push(own.mock.calls.length);
      if (own.mock.calls.length < 3) setImmediate(watch);
      else correction.stop();
    };
    setImmediate(watch);
    await correction.run();
    expect(own.mock.calls.length).toBeLessThan(20);
    expect(atTurn.some((calls) => calls > 0 && calls < 3)).toBe(true);
    // A stopped pass starts over, and one that ends has asked for each once.
    own.mockClear();
    sessions.mockClear();
    await new StoredFailureCorrection(storage).run();
    expect(own.mock.calls.map(([, id]) => id).sort()).toEqual(
      Array.from({ length: 20 }, (_, index) => `e${index + 1}`).sort(),
    );
    expect(sessions).toHaveBeenCalledTimes(1);
    expect(all).not.toHaveBeenCalled();
    expect(storage.isEnvironmentCorrectionDone("failures-kept-after-success")).toBe(true);
  });

  test("is due again when it was stopped or a write failed", async () => {
    await environment("e1", tabFailure());
    spyOn(storage, "readNativeAgentSessionsSnapshot").mockResolvedValue([session()]);
    const stopped = new StoredFailureCorrection(storage);
    stopped.stop();
    await stopped.run();
    expect((await storage.getEnvironment("e1"))!.unreadReason).toBe("agent_failed");

    const write = spyOn(storage, "replaceProvenEnvironmentFailures").mockRejectedValueOnce(
      new Error("offline"),
    );
    await expect(new StoredFailureCorrection(storage).run()).rejects.toThrow("offline");
    write.mockRestore();
    await new StoredFailureCorrection(storage).run();
    expect((await storage.getEnvironment("e1"))!.unreadReason).toBe("agent_finished");
  });
});

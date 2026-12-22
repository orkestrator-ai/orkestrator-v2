import { expect, test } from "bun:test";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import type { BuildPipelineProvider } from "../build-pipeline/provider.js";
import { MailWorld } from "../agent-mail-world-test-support.js";
import {
  addPipelineEnvironment,
  ScriptedSteerProvider,
} from "../build-pipeline/pipeline-worker-mail-test-support.js";
import { makeMailChecksDue } from "../storage/test-support.js";
import { MultiReviewWorkerMail } from "./worker-mail.js";
import {
  combineWorkerMailPorts,
  type PipelineWorkerMailPort,
} from "../build-pipeline/worker-mail.js";
import { pipelineWorkerTabId } from "@orkestrator/protocol/pipeline-worker-mail";

test("mail ports route every operation to the owning pipeline or Multi Review", async () => {
  const calls: string[] = [];
  const port = (address: string): PipelineWorkerMailPort => ({
    state: async (_env, tab) => (tab === address ? "running" : null),
    steer: async () => {
      calls.push(address + ":steer");
      return { outcome: "applied" };
    },
    reconcileDelivery: async () => {
      calls.push(address + ":delivery");
      return "dispatched";
    },
    reconcileSteer: async () => {
      calls.push(address + ":reconcile");
      return "not-dispatched";
    },
  });
  const combined = combineWorkerMailPorts([port("pipeline"), port("review")]);
  for (const tabId of ["pipeline", "review"]) {
    expect(await combined.state("env", tabId)).toBe("running");
    expect(
      await combined.steer({ environmentId: "env", tabId, requestId: "request", text: "mail" }),
    ).toEqual({ outcome: "applied" });
    expect(await combined.reconcileDelivery("env", tabId, "request")).toBe("dispatched");
    expect(await combined.reconcileSteer("env", tabId, "request")).toBe("not-dispatched");
  }
  expect(calls).toEqual([
    "pipeline:steer",
    "pipeline:delivery",
    "pipeline:reconcile",
    "review:steer",
    "review:delivery",
    "review:reconcile",
  ]);
  expect(await combined.reconcileDelivery("env", "missing", "request")).toBe("unknown");
  expect(
    (
      await combined.steer({
        environmentId: "env",
        tabId: "missing",
        requestId: "request",
        text: "",
      })
    ).outcome,
  ).toBe("refused");
});

test("reviewer steering uses current run identity and reconciles interrupted claims conservatively", async () => {
  const workflow = {
    id: "review",
    environmentId: "env",
    phase: "reviewing",
    reviewers: [
      {
        id: "r",
        agent: "claude",
        model: "opus",
        status: "running",
        sessionKey: "key",
        providerSessionId: "session",
        dispatchState: "sent",
        requestId: "delivery",
      },
    ],
  } as MultiReviewWorkflow;
  let outcome = "rejected";
  let reading: string | undefined;
  let status = "absent";
  let throwAction = false;
  const provider = {
    steerSupported: async () => true,
    activeSteerRun: async () => ({ state: "running", runId: "current-run" }),
    performSessionAction: async (_id: string, action: { expectedRunId: string }) => {
      expect(action.expectedRunId).toBe("current-run");
      if (throwAction) throw new Error("transport lost");
      return { outcome, ...(reading ? { reading } : {}) };
    },
    steerStatus: async () => status,
  } as unknown as BuildPipelineProvider;
  const mail = new MultiReviewWorkerMail({
    storage: { listMultiReviewWorkflows: async () => [{ snapshot: workflow }] } as never,
    withLock: async (_id, run) => run(),
    provider: async () => provider,
  });
  const tabId = pipelineWorkerTabId("key");
  const input = { environmentId: "env", tabId, requestId: "steer", text: "mail" };
  expect((await mail.steer(input)).outcome).toBe("refused");
  outcome = "unknown";
  expect((await mail.steer(input)).outcome).toBe("unknown");
  throwAction = true;
  expect((await mail.steer(input)).outcome).toBe("unknown");
  expect(await mail.reconcileDelivery("env", tabId, "delivery")).toBe("dispatched");
  expect(await mail.reconcileDelivery("env", tabId, "other")).toBe("not-dispatched");
  expect(await mail.reconcileSteer("env", tabId, "steer")).toBe("not-dispatched");
  status = "dispatched";
  expect(await mail.reconcileSteer("env", tabId, "steer")).toBe("dispatched");
  status = "waiting";
  expect(await mail.reconcileSteer("env", tabId, "steer")).toBe("waiting");
  status = "unknown";
  expect(await mail.reconcileSteer("env", tabId, "steer")).toBe("unknown");
  // Applied, and the reviewer has not read it: a stop can still drop it.
  throwAction = false;
  outcome = "applied";
  expect(await mail.steer(input)).toEqual({ outcome: "applied" });
  reading = "waiting";
  expect(await mail.steer(input)).toEqual({ outcome: "applied", reading: "waiting" });
  workflow.reviewers[0]!.sessionKey = "new-attempt";
  expect((await mail.steer(input)).outcome).toBe("refused");
  expect(await mail.reconcileDelivery("env", tabId, "delivery")).toBe("unknown");
});

/** One reviewer mid-turn, in a mail world whose workers are a Multi Review's. */
async function reviewerWithUnreadSteer() {
  const scripted = new ScriptedSteerProvider();
  const world = await MailWorld.create({
    pipelineWorkers: (storage) =>
      new MultiReviewWorkerMail({
        storage,
        withLock: async (_id, run) => run(),
        provider: async () => scripted.provider(),
      }),
  });
  const environmentId = await addPipelineEnvironment(world);
  const timestamp = new Date(0).toISOString();
  const workflow: MultiReviewWorkflow = {
    version: 1,
    controller: "backend",
    id: "review",
    environmentId,
    projectId: world.projectId,
    targetBranch: "main",
    reviewers: [
      {
        id: "reviewer",
        agent: "claude",
        model: "opus",
        status: "running",
        sessionKey: "review:reviewer",
        providerSessionId: "session",
        dispatchState: "sent",
      },
    ],
    addressFindingsModel: { agent: "codex", model: "gpt-test" },
    phase: "reviewing",
    createdAt: timestamp,
    updatedAt: timestamp,
    backendRevision: 0,
  };
  await world.storage.saveMultiReviewWorkflow("review", environmentId, 1, workflow);
  await world.storage.synchronizeAgentMailboxes();
  scripted.reading = "waiting";
  scripted.recoveredSteer = "waiting";
  const main = await world.main();
  const tabId = pipelineWorkerTabId("review:reviewer");
  const sent = await world.delegate(main, { environmentId, tabId }, "Check the migration too.", {
    deliverNow: true,
  });
  return {
    world,
    scripted,
    environmentId,
    tabId,
    sent,
    read: () => world.storage.getAgentMailMessage(environmentId, tabId, sent.id),
    notices: async () =>
      (await world.storage.getAgentMailMailbox(main.environmentId, main.tabId)).messages.filter(
        (item) => item.notice?.state === "mail-expired",
      ),
    finish: async () => {
      const record = (await world.storage.getMultiReviewWorkflow("review"))!;
      workflow.phase = "completed";
      workflow.reviewers[0]!.status = "completed";
      await world.storage.saveMultiReviewWorkflow(
        "review",
        environmentId,
        1,
        workflow,
        record.revision,
      );
      await world.storage.synchronizeAgentMailboxes();
    },
  };
}

test("a reviewer's turn that stops without reading its mail gets it as the next turn", async () => {
  const review = await reviewerWithUnreadSteer();
  const { world, scripted, environmentId, tabId, sent, read } = review;
  try {
    expect(sent.deliverNow).toBe("verifying");
    expect(scripted.steers).toHaveLength(1);
    // Still in its step: nothing to hand over, and nothing sent twice.
    expect(await world.mail.claimPipelineWorkerMail(environmentId, tabId, "early")).toBeNull();
    scripted.recoveredSteer = "absent";
    const claim = await world.mail.claimPipelineWorkerMail(environmentId, tabId, "next-turn");
    expect(claim?.messageIds).toEqual([sent.id]);
    expect(claim?.text).toContain("Check the migration too.");
    await world.mail.settlePipelineWorkerMail(environmentId, tabId, [sent.id], "accepted");
    expect((await read()).placement).toBe("injected");
    expect(scripted.steers).toHaveLength(1);
  } finally {
    await world.close();
  }
});

test.each([
  ["dispatched", "injected", 0],
  ["absent", "expired", 1],
] as const)(
  "mail a finished reviewer still held settles as %s",
  async (answer, placement, told) => {
    const review = await reviewerWithUnreadSteer();
    const { world, scripted, read, notices, finish } = review;
    try {
      await finish();
      expect((await read()).placement).toBe("pending-inject");
      expect(await notices()).toHaveLength(0);
      scripted.recoveredSteer = answer;
      await makeMailChecksDue(world.storage);
      await world.mail.drainInjects();
      expect((await read()).placement).toBe(placement);
      expect(await notices()).toHaveLength(told);
    } finally {
      await world.close();
    }
  },
);

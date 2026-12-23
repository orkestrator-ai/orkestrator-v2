import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { COORDINATOR_WORKSPACE_VERSION } from "@orkestrator/protocol/coordinator";
import {
  MAX_COORDINATOR_ACTION_RECEIPTS,
  type CoordinatorActionReceipt,
} from "@orkestrator/protocol/coordinator-surfaces";
import { StorageService } from "./service.js";
import { seedStore } from "./test-support.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

const asker = { coordinatorId: "c", conversationId: "main", mailboxIncarnationId: "box" };
const question = (id: string) => ({ id, reportId: `r-${id}`, originalMessageId: "m", asker });

function receipt(
  requestId: string,
  extra: Partial<CoordinatorActionReceipt> = {},
): CoordinatorActionReceipt {
  return {
    coordinatorId: "home",
    projectId: "orkestrator:home",
    conversationId: "main",
    requestId,
    action: "launch-terminal",
    payloadHash: `hash-${requestId}`,
    state: "completed",
    result: {},
    createdAt: "2026-12-01T00:00:00.000Z",
    completedAt: "2026-12-01T00:00:01.000Z",
    ...extra,
  };
}

const handoff = (requestId: string, homeWork?: CoordinatorActionReceipt["homeWork"]) =>
  receipt(requestId, {
    action: "delegate-project-work",
    result: { homeReports: true, mailboxIncarnationId: "box" },
    ...(homeWork ? { homeWork } : {}),
  });

async function storageWith(actionReceipts: CoordinatorActionReceipt[]) {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-home-work-"));
  directories.push(directory);
  seedStore(directory, "coordinators.json", {
    version: COORDINATOR_WORKSPACE_VERSION,
    revision: 1,
    workspaces: {},
    workflows: [],
    actionReceipts,
  });
  const storage = new StorageService(directory);
  await storage.init();
  return storage;
}

/** The completed receipts still held, among those named. */
async function held(storage: StorageService, ids: string[]) {
  const found = await Promise.all(
    ids.map((id) => storage.coordinators.getCompletedCoordinatorActionReceipt("home", id)),
  );
  return ids.filter((_, index) => found[index]);
}
const work = async (storage: StorageService) =>
  (await storage.coordinators.getCompletedCoordinatorActionReceipt("home", "home-1"))!.homeWork!;

const admit = (storage: StorageService, requestId: string) =>
  storage.coordinators.admitCoordinatorActionReceipt({
    coordinatorId: "home",
    projectId: "orkestrator:home",
    conversationId: "main",
    requestId,
    action: "launch-terminal",
    payloadHash: `hash-${requestId}`,
  });

describe("delegated work on its handoff receipt", () => {
  test("a full receipt store evicts finished actions before a task still being worked on", async () => {
    const filler = Array.from({ length: MAX_COORDINATOR_ACTION_RECEIPTS - 3 }, (_, i) =>
      receipt(`other-${i}`),
    );
    const storage = await storageWith([
      handoff("home-open", {
        status: "progress",
        latestMessageId: "1",
        questions: [question("q")],
      }),
      handoff("home-done", { status: "completed", latestMessageId: "2", questions: [] }),
      receipt("plain"),
      ...filler,
    ]);
    await admit(storage, "new-1");
    await admit(storage, "new-2");
    const ids = await held(storage, ["home-open", "home-done", "plain"]);
    // The finished handoff and the plain action went first; the open task stays answerable.
    expect(ids).toContain("home-open");
    expect(ids).not.toContain("home-done");
    expect(ids).not.toContain("plain");
    expect(await storage.coordinators.findHomeQuestion("home", "main", "q")).toMatchObject({
      requestId: "home-open",
    });
  });

  test("when only open tasks remain, the oldest goes rather than refusing every action", async () => {
    const storage = await storageWith(
      Array.from({ length: MAX_COORDINATOR_ACTION_RECEIPTS }, (_, i) => handoff(`home-${i}`)),
    );
    expect(await admit(storage, "new")).toMatchObject({ claimed: true });
    expect(await held(storage, ["home-0", "home-1"])).toEqual(["home-1"]);
  });

  test("questions are tracked by identity: a lost write is recovered and an answer is never reopened", async () => {
    const storage = await storageWith([handoff("home-1")]);
    const record = storage.coordinators.recordHomeWork.bind(storage.coordinators);
    // The question's write was lost; newer progress landed first.
    await record("home", "home-1", { kind: "report", messageId: "002", status: "progress" });
    await record("home", "home-1", {
      kind: "report",
      messageId: "001",
      status: "question",
      question: question("001"),
    });
    let current = await work(storage);
    expect(current).toMatchObject({ status: "progress", latestMessageId: "002" });
    expect(current.questions.map((q) => q.id)).toEqual(["001"]);
    await record("home", "home-1", {
      kind: "answered",
      answered: { id: "001", fingerprint: "f", placement: "injected" },
    });
    // A replay of the answered question after a lost acknowledgement.
    await record("home", "home-1", {
      kind: "report",
      messageId: "001",
      status: "question",
      question: question("001"),
    });
    current = await work(storage);
    expect(current.questions).toEqual([]);
    expect(current.answered).toEqual([{ id: "001", fingerprint: "f", placement: "injected" }]);
    expect(await storage.coordinators.findHomeQuestion("home", "main", "001")).toMatchObject({
      requestId: "home-1",
    });
    await record("home", "home-1", { kind: "report", messageId: "003", status: "completed" });
    await record("home", "home-1", { kind: "report", messageId: "004", status: "progress" });
    current = await work(storage);
    expect(current).toMatchObject({ status: "completed", latestMessageId: "003", questions: [] });
  });

  test("a dispatch still in flight is reported pending, not missing", async () => {
    const storage = await storageWith([]);
    await storage.coordinators.admitCoordinatorActionReceipt({
      coordinatorId: "home",
      projectId: "orkestrator:home",
      conversationId: "main",
      requestId: "home-1",
      action: "delegate-project-work",
      payloadHash: "hash",
    });
    expect(await storage.coordinators.pendingHomeHandoff("home", "home-1")).toMatchObject({
      payloadHash: "hash",
    });
    await storage.coordinators.completeCoordinatorActionReceipt("home", "home-1", {});
    expect(await storage.coordinators.pendingHomeHandoff("home", "home-1")).toBeNull();
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  MAX_HOME_STATUS_ROUNDS,
  MAX_OPEN_HOME_STATUS_ROUNDS,
  type HomeStatusRound,
  type HomeStatusTarget,
} from "./home-status-rounds.js";
import { createProject, StorageService } from "./service.js";
import { seedStore } from "./test-support.js";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function openDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "ork-home-status-rounds-"));
  directories.push(directory);
  return directory;
}

const target = (projectId: string, extra: Partial<HomeStatusTarget> = {}): HomeStatusTarget => ({
  key: `key-${projectId}`,
  label: projectId,
  machine: "Build",
  nodeId: "bk_self" as HomeStatusTarget["nodeId"],
  projectId,
  questionId: `q-${projectId}`,
  state: "pending",
  attempts: 0,
  ...extra,
});

const round = (index: number, extra: Partial<HomeStatusRound> = {}): HomeStatusRound => ({
  id: `round-${index}`,
  requestId: `request-${index}`,
  payloadHash: `hash-${index}`,
  conversationId: "main",
  mailboxIncarnationId: "box",
  question: "Any news?",
  createdAt: new Date(Date.UTC(2026, 11, 1, 9, index)).toISOString(),
  deadline: 1,
  targets: [target("app")],
  ...extra,
});

describe("status question rounds", () => {
  test("a repeated request replays its stored round after a restart, and a changed one conflicts", async () => {
    const directory = await openDirectory();
    const first = new StorageService(directory);
    await first.init();
    expect(first.homeStatusRounds.admitHomeStatusRound(round(1))).toMatchObject({
      outcome: "admitted",
    });
    first.homeStatusRounds.updateHomeStatusRound("round-1", (stored) => ({
      ...stored,
      targets: [{ ...stored.targets[0]!, state: "asked" }],
    }));

    const restarted = new StorageService(directory);
    await restarted.init();
    const { homeStatusRounds: store } = restarted;
    expect(store.admitHomeStatusRound(round(1))).toMatchObject({
      outcome: "replayed",
      round: { targets: [{ state: "asked" }] },
    });
    expect(store.admitHomeStatusRound(round(1, { payloadHash: "other" }))).toEqual({
      outcome: "conflict",
    });
    // The same question under a new request ID joins the round that is open.
    expect(store.admitHomeStatusRound(round(2, { payloadHash: "hash-1" }))).toMatchObject({
      outcome: "replayed",
      round: { id: "round-1" },
    });
    store.updateHomeStatusRound("round-1", (stored) => ({ ...stored, closedAt: "2026-12-02" }));
    expect(store.admitHomeStatusRound(round(2, { payloadHash: "hash-1" }))).toMatchObject({
      outcome: "admitted",
    });
  });

  test("open rounds are bounded and never dropped; only settled ones make room", async () => {
    const storage = new StorageService(await openDirectory());
    await storage.init();
    const { homeStatusRounds: store } = storage;
    const close = (index: number, extra: Partial<HomeStatusRound> = {}) =>
      store.updateHomeStatusRound(`round-${index}`, (stored) => ({
        ...stored,
        closedAt: "2026-12-02T00:00:00.000Z",
        ...extra,
      }));
    for (let index = 0; index < MAX_OPEN_HOME_STATUS_ROUNDS; index += 1)
      expect(store.admitHomeStatusRound(round(index)).outcome).toBe("admitted");
    expect(store.admitHomeStatusRound(round(50))).toEqual({ outcome: "too-many-open" });
    // Another conversation has its own allowance.
    expect(store.admitHomeStatusRound(round(51, { conversationId: "earlier-main" })).outcome).toBe(
      "admitted",
    );

    // Round 0 stays open, and round 1's update was not handed over yet.
    close(1, { update: "waiting for Agent Mail" });
    for (let index = 2; index < MAX_OPEN_HOME_STATUS_ROUNDS; index += 1) close(index);
    for (let index = 5; index < 20; index += 1) {
      expect(store.admitHomeStatusRound(round(index)).outcome).toBe("admitted");
      close(index);
    }
    const kept = (await store.listHomeStatusRounds()).filter(
      (stored) => stored.conversationId === "main",
    );
    expect(kept).toHaveLength(MAX_HOME_STATUS_ROUNDS);
    expect(kept.slice(0, 2).map(({ id }) => id)).toEqual(["round-0", "round-1"]);
    expect(kept.at(-1)!.id).toBe("round-19");
  });

  test("an unreadable row is skipped rather than breaking the others", async () => {
    const directory = await openDirectory();
    await seedStore(directory, "home-status-rounds.json", {
      "round-1": round(1),
      broken: { id: "broken", targets: "none" },
      future: round(3, { id: "future", targets: [target("app", { state: "new" as never })] }),
    });
    const storage = new StorageService(directory);
    await storage.init();
    const { homeStatusRounds: store } = storage;
    expect((await store.listHomeStatusRounds()).map(({ id }) => id)).toEqual(["round-1"]);
    expect(store.getHomeStatusRound("broken")).toBeNull();
    expect(store.updateHomeStatusRound("broken", (stored) => stored)).toBeNull();
  });

  test("deleting a project drops its reply and leaves the others", async () => {
    const storage = new StorageService(await openDirectory());
    await storage.init();
    const project = await storage.addProject(createProject("https://github.com/team/app.git"));
    const { homeStatusRounds: store } = storage;
    const reply = { body: "Private progress", at: "2026-12-01", late: false };
    store.admitHomeStatusRound(
      round(1, {
        targets: [
          target(project.id, { state: "replied", reply }),
          target("other", { state: "replied", reply: { ...reply, body: "Still here" } }),
        ],
      }),
    );
    await storage.removeProject(project.id);
    expect(store.getHomeStatusRound("round-1")!.targets).toEqual([
      expect.not.objectContaining({ reply: expect.anything() }),
      expect.objectContaining({ reply: expect.objectContaining({ body: "Still here" }) }),
    ]);
    expect(store.getHomeStatusRound("round-1")!.targets[0]).toMatchObject({
      state: "unavailable",
      reason: "The project was deleted.",
    });
  });
});

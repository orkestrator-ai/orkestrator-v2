import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_REQUEST_ID_REUSED_ERROR,
  COORDINATOR_WORKSPACE_VERSION,
  type CoordinatorWorkflowAssociation,
  type CoordinatorWorkspace,
} from "@orkestrator/protocol/coordinator";
import {
  MAX_COORDINATOR_ACTION_RECEIPTS,
  type CoordinatorActionReceipt,
} from "@orkestrator/protocol/coordinator-surfaces";
import { WorkerTabCloseAdmission } from "../worker-tab-close-admission.js";
import {
  COORDINATOR_WORKFLOW_CLEANUP_BATCH,
  MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS,
} from "../coordinator/workflow-retention.js";
import {
  COORDINATOR_RECORD_ROWS_VERSION,
  coordinatorChangeRows,
  type CoordinatorStore,
} from "./coordinator-record-rows.js";
import { StorageDatabase, StorageDatabaseVersionError, type StoreLayout } from "./database.js";
import { StorageService } from "./service.js";
import {
  LEGACY_JSON_DIRECTORY,
  openBackendDatabase,
  STORAGE_MIGRATIONS,
  storeLayout,
} from "./stores.js";
import {
  readStoredCoordinatorWorkflows,
  readStoredValue,
  seedStore,
  storageDatabase,
  storageInternals,
  writeLegacyStore,
} from "./test-support.js";

const directories: string[] = [];
const services: StorageService[] = [];

afterEach(async () => {
  for (const service of services.splice(0)) service.close();
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function dataDir(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-coordinator-rows-"));
  directories.push(directory);
  return directory;
}

async function open(directory: string): Promise<StorageService> {
  const storage = new StorageService(directory);
  services.push(storage);
  await storage.init();
  return storage;
}

const OLD = "2026-01-01T00:00:00.000Z";

function workspace(projectId: string): CoordinatorWorkspace {
  return {
    version: COORDINATOR_WORKSPACE_VERSION,
    id: `coordinator-${projectId}`,
    projectId,
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [],
    selectedConversationId: null,
    repositoryContextRevision: 0,
    createdAt: OLD,
    updatedAt: OLD,
  };
}

/** A finished delegation from long ago, which cleanup may clear. */
function record(
  id: string,
  overrides: Partial<CoordinatorWorkflowAssociation> = {},
): CoordinatorWorkflowAssociation {
  return {
    id,
    projectId: "p1",
    coordinatorId: "coordinator-p1",
    conversationId: "main",
    kind: "environment",
    resourceId: `environment-${id}`,
    requestId: `request-${id}`,
    payloadHash: `hash-${id}`,
    createdAt: OLD,
    delegation: {
      requestedAt: OLD,
      workerTabId: "tab",
      state: "completed",
      completedAt: OLD,
      wokenAt: OLD,
    },
    ...overrides,
  };
}

function receipt(
  requestId: string,
  overrides: Partial<CoordinatorActionReceipt> = {},
): CoordinatorActionReceipt {
  return {
    coordinatorId: "coordinator-p1",
    projectId: "p1",
    conversationId: "main",
    requestId,
    action: "launch-terminal",
    payloadHash: `hash-${requestId}`,
    state: "completed",
    result: { answer: requestId },
    createdAt: OLD,
    completedAt: OLD,
    ...overrides,
  };
}

const records = (count: number) => Array.from({ length: count }, (_, i) => record(`r-${i}`));
const receipts = (count: number) => Array.from({ length: count }, (_, i) => receipt(`a-${i}`));

/** The store as a build before version 17 wrote it: records as arrays in one document. */
function formerStore(
  workflows: unknown[] = [],
  actionReceipts: unknown[] = [],
): Record<string, unknown> {
  return {
    version: COORDINATOR_WORKSPACE_VERSION,
    revision: 7,
    workspaces: { p2: workspace("p2"), p1: workspace("p1") },
    workflows,
    actionReceipts,
  };
}

const FORMER_MIGRATIONS = STORAGE_MIGRATIONS.filter(
  (migration) => migration.version < COORDINATOR_RECORD_ROWS_VERSION,
);
const formerLayout = (store: string): StoreLayout =>
  store === "coordinators" ? { kind: "envelope", collections: ["workspaces"] } : storeLayout(store);
const openFormer = (directory: string) =>
  new StorageDatabase(directory, { layoutFor: formerLayout, migrations: FORMER_MIGRATIONS });

function seedFormer(directory: string, value: unknown): void {
  const before = openFormer(directory);
  before.writeStore("coordinators", value);
  before.close();
}

type LoggedWrite = { op: string; collection: string; key: string };

/** Records every coordinator row this service's connection writes, in SQLite itself. */
function watchRows(storage: StorageService): () => LoggedWrite[] {
  const { db } = storageDatabase(storage);
  db.exec("CREATE TEMP TABLE row_log (op TEXT, collection TEXT, key TEXT)");
  for (const [op, row] of [
    ["INSERT", "NEW"],
    ["UPDATE", "NEW"],
    ["DELETE", "OLD"],
  ]) {
    db.exec(
      `CREATE TEMP TRIGGER log_${op} AFTER ${op} ON main.store_rows WHEN ${row}.store = 'coordinators'
       BEGIN INSERT INTO row_log VALUES ('${op}', ${row}.collection, ${row}.key); END`,
    );
  }
  return () => {
    const rows = db.query("SELECT op, collection, key FROM row_log").all() as LoggedWrite[];
    db.exec("DELETE FROM row_log");
    return rows;
  };
}

/** The total length of the JSON `run` serialized in this process. */
async function serializedBy(run: () => Promise<unknown>): Promise<number> {
  const original = JSON.stringify;
  let length = 0;
  const spy = spyOn(JSON, "stringify").mockImplementation(((...args: [unknown]) => {
    const text = original(...args) as string | undefined;
    length += text?.length ?? 0;
    return text;
  }) as typeof JSON.stringify);
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return length;
}

describe("upgrading to one row per coordinator record", () => {
  test("keeps every record and receipt with its content and order", async () => {
    const directory = await dataDir();
    const now = new Date().toISOString();
    const workflows = [
      record("z-first"),
      record("running", {
        createdAt: now,
        delegation: { requestedAt: now, workerTabId: "tab", state: "running" },
      }),
      record("42"), // JavaScript would move these keys to the front of an object
      record("7"),
      record("__proto__"),
      record("replayable", { createdAt: now, requestAliases: [{ requestId: "x" }] as never }),
      record("pending", { pending: true, claimPid: 1, createdAt: now }),
      record("gone", { nodeId: "node", remoteGoneAt: now }),
      record("a-last"),
    ];
    const actionReceipts = [
      receipt("9"),
      receipt("1", { state: "pending", claimPid: 1, result: undefined }),
      receipt("1", { coordinatorId: "coordinator-p2", projectId: "p2" }),
      receipt("0"),
    ];
    seedFormer(directory, formerStore(workflows, actionReceipts));

    const storage = await open(directory);
    expect(storageDatabase(storage).schemaVersion()).toBeGreaterThanOrEqual(
      COORDINATOR_RECORD_ROWS_VERSION,
    );
    const store = await storageInternals(storage).repos.coordinators.loadCoordinatorStore();
    const plain = (value: unknown) => JSON.stringify(value);
    expect(plain(store.workflows)).toBe(plain(workflows));
    expect(plain(store.actionReceipts)).toBe(plain(actionReceipts));
    expect(store.revision).toBe(7);
    expect(Object.keys(store.workspaces)).toEqual(["p2", "p1"]);

    const header = storageDatabase(storage).readStoreHeader("coordinators")!;
    expect(header.mode).toBe("rows");
    expect(header.document!.length).toBeLessThan(200);
  });

  test("keeps both of two records an old array held under one identity", async () => {
    const directory = await dataDir();
    seedFormer(
      directory,
      formerStore(
        [
          record("same"),
          record("same", { requestId: "second", nodeId: "node" }),
          record("other"),
          null,
          {},
        ],
        [receipt("same"), receipt("same", { payloadHash: "second" })],
      ),
    );
    const storage = await open(directory);
    const all = () => storage.coordinators.listAllCoordinatorWorkflowAssociations();
    expect((await all()).map((item) => item.requestId)).toEqual([
      "request-same",
      "second",
      "request-other",
    ]);
    // A change to the later one is written to its own row, and a whole save keeps both.
    await storage.coordinators.releaseCoordinatorNodeWorkflows("node", "forgotten");
    await storage.coordinators.deleteCoordinatorByProject("p2");
    expect((await all()).map((item) => [item.requestId, item.nodeRelease?.reason])).toEqual([
      ["request-same", undefined],
      ["second", "forgotten"],
      ["request-other", undefined],
    ]);
  });

  // A retired JSON copy forces whole saves; without one, single rows are written.
  for (const source of ["rows", "a retired JSON copy"] as const) {
    test(`removes only the intended one of two records under one id (${source})`, async () => {
      const directory = await dataDir();
      const review = { kind: "multi-review", nodeId: "node", delegation: undefined } as const;
      const pending = { pending: true, claimPid: process.pid, delegation: undefined };
      const former = formerStore([
        record("released", pending),
        record("released", { requestId: "second-released" }),
        record("merged", { ...review, ...pending }),
        record("merged", { requestId: "second-merged" }),
        record("owner", { ...review, resourceId: "shared" }),
      ]);
      if (source === "rows") seedFormer(directory, former);
      else writeLegacyStore(directory, "coordinators.json", former);
      const storage = await open(directory);
      const { coordinators } = storage;
      const requests = async () =>
        (await coordinators.listAllCoordinatorWorkflowAssociations()).map((item) => item.requestId);

      expect(await coordinators.releasePendingCoordinatorWorkflowAssociation("released")).toBe(
        true,
      );
      expect(await requests()).toEqual([
        "second-released",
        "request-merged",
        "second-merged",
        "request-owner",
      ]);

      const owner = await coordinators.completeCoordinatorWorkflowAssociation("merged", "shared");
      expect(owner.requestAliases?.map((alias) => alias.requestId)).toEqual(["request-merged"]);
      const left = ["second-released", "second-merged", "request-owner"];
      expect(await requests()).toEqual(left);

      // The later records keep their own rows, so a further change and a restart find them.
      expect(await coordinators.releasePendingCoordinatorWorkflowAssociation("released")).toBe(
        false,
      );
      storage.close();
      const reopened = await open(directory);
      expect(
        (await reopened.coordinators.listAllCoordinatorWorkflowAssociations()).map(
          (item) => item.requestId,
        ),
      ).toEqual(left);
    });
  }

  test("imports a JSON store straight into rows", async () => {
    const directory = await dataDir();
    const workflows = records(3);
    writeLegacyStore(directory, "coordinators.json", formerStore(workflows, receipts(2)));
    const storage = await open(directory);
    expect(await storage.coordinators.listAllCoordinatorWorkflowAssociations()).toEqual(workflows);
    expect(storageDatabase(storage).readStoreHeader("coordinators")!.mode).toBe("rows");
  });

  test("an upgrade killed part-way completes on the next start", async () => {
    const directory = await dataDir();
    const workflows = records(500);
    const actionReceipts = receipts(200);
    seedFormer(directory, formerStore(workflows, actionReceipts));

    // The child writes the rows, then dies before its transaction commits.
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { StorageDatabase } = await import(${JSON.stringify(path.join(import.meta.dir, "database.ts"))});
         const { STORAGE_MIGRATIONS, storeLayout } = await import(${JSON.stringify(path.join(import.meta.dir, "stores.ts"))});
         const migrations = STORAGE_MIGRATIONS.map((migration) =>
           migration.version !== ${COORDINATOR_RECORD_ROWS_VERSION} ? migration : {
             ...migration,
             up(context) {
               migration.up(context);
               const { rows } = context.db.query(
                 "SELECT count(*) AS rows FROM store_rows WHERE store = 'coordinators'").get();
               require("node:fs").writeSync(1, String(rows));
               process.kill(process.pid, "SIGKILL");
             },
           });
         new StorageDatabase(${JSON.stringify(directory)}, { layoutFor: storeLayout, migrations });`,
      ],
      { stdout: "pipe", stderr: "inherit", env: { ...process.env, NODE_ENV: "test" } },
    );
    expect(await new Response(child.stdout).text()).toBe("702");
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");

    const former = openFormer(directory);
    expect(former.schemaVersion()).toBe(COORDINATOR_RECORD_ROWS_VERSION - 1);
    expect(former.readStore("coordinators")!.value).toEqual(formerStore(workflows, actionReceipts));
    former.close();

    const storage = await open(directory);
    const store = await storageInternals(storage).repos.coordinators.loadCoordinatorStore();
    expect(store.workflows).toEqual(workflows);
    expect(store.actionReceipts).toEqual(actionReceipts);
  });

  test("an older version refuses the upgraded directory and changes nothing", async () => {
    const directory = await dataDir();
    seedFormer(directory, formerStore(records(3), receipts(2)));
    openBackendDatabase(directory).close();
    const upgraded = readStoredValue(directory, "coordinators.json");
    expect(() => openFormer(directory)).toThrow(StorageDatabaseVersionError);
    expect(readStoredValue(directory, "coordinators.json")).toEqual(upgraded);
    expect(readStoredCoordinatorWorkflows(directory)).toEqual(records(3));
  });

  test("a request recorded before the upgrade still replays, and its id is not reusable", async () => {
    const directory = await dataDir();
    const now = new Date().toISOString();
    const recent = record("recent", { createdAt: now });
    seedFormer(directory, formerStore([recent], [receipt("done")]));
    const { coordinators } = await open(directory);

    expect(
      await coordinators.reserveCoordinatorWorkflowAssociation({ ...recent, id: "retry" }),
    ).toEqual({ association: recent, claimed: false });
    await expect(
      coordinators.reserveCoordinatorWorkflowAssociation({
        ...recent,
        id: "retry",
        payloadHash: "different",
      }),
    ).rejects.toThrow(COORDINATOR_REQUEST_ID_REUSED_ERROR);

    const { coordinatorId, projectId, conversationId, requestId, action, payloadHash } =
      receipt("done");
    const input = { coordinatorId, projectId, conversationId, requestId, action, payloadHash };
    expect(await coordinators.admitCoordinatorActionReceipt(input)).toEqual({
      receipt: receipt("done"),
      claimed: false,
    });
    await expect(
      coordinators.admitCoordinatorActionReceipt({ ...input, payloadHash: "different" }),
    ).rejects.toThrow(COORDINATOR_REQUEST_ID_REUSED_ERROR);
  });
});

describe("saving one coordinator record", () => {
  test("a change writes only its own row and serializes no other record", async () => {
    const directory = await dataDir();
    seedStore(
      directory,
      "coordinators.json",
      formerStore(records(2_500), receipts(MAX_COORDINATOR_ACTION_RECEIPTS)),
    );
    const storage = await open(directory);
    const { coordinators } = storage;
    const written = watchRows(storage);
    const check = async (run: () => Promise<unknown>, expected: LoggedWrite[]) => {
      // The whole store is about 2 MB; one record is under 1 KB.
      expect(await serializedBy(run)).toBeLessThan(400_000);
      expect(written()).toEqual(expected);
    };

    await check(
      () =>
        coordinators.updateCoordinatorWorkflowAssociation("r-1200", (item) => {
          item.lastNotifiedRevision = 3;
          return true;
        }),
      [{ op: "UPDATE", collection: "workflows", key: "r-1200" }],
    );
    await check(
      () => coordinators.saveCoordinatorWorkflowAssociation(record("added")),
      [{ op: "INSERT", collection: "workflows", key: "added" }],
    );
    await check(
      () =>
        coordinators.mutateCoordinatorWorkspace("p1", (current) => ({
          ...current!,
          lifecycleState: "paused",
        })),
      [{ op: "UPDATE", collection: "workspaces", key: "p1" }],
    );
    const key = (id: string) => JSON.stringify(["coordinator-p1", id]);
    await check(
      () =>
        coordinators.admitCoordinatorActionReceipt({
          coordinatorId: "coordinator-p1",
          projectId: "p1",
          conversationId: "main",
          requestId: "new",
          action: "launch-terminal",
          payloadHash: "hash",
        }),
      [
        { op: "DELETE", collection: "actionReceipts", key: key("a-0") },
        { op: "INSERT", collection: "actionReceipts", key: key("new") },
      ],
    );

    const all = await coordinators.listAllCoordinatorWorkflowAssociations();
    expect(all).toHaveLength(2_501);
    expect(all[1_200]).toMatchObject({ id: "r-1200", lastNotifiedRevision: 3 });
    expect(all.at(-1)!.id).toBe("added");
  });

  test("a full store clears old records and adds the new one in one commit, or does neither", async () => {
    const directory = await dataDir();
    const full = records(MAX_COORDINATOR_WORKFLOW_ASSOCIATIONS);
    seedStore(directory, "coordinators.json", formerStore(full));
    const storage = await open(directory);
    const { db } = storageDatabase(storage);
    db.exec(
      `CREATE TEMP TRIGGER refuse BEFORE INSERT ON main.store_rows
       WHEN NEW.store = 'coordinators' AND NEW.key = 'new'
       BEGIN SELECT RAISE(ABORT, 'disk refused'); END`,
    );
    const before = storage.coordinators.coordinatorStoreRevision();
    await expect(
      storage.coordinators.saveCoordinatorWorkflowAssociation(record("new")),
    ).rejects.toThrow("disk refused");
    expect(storage.coordinators.coordinatorStoreRevision()).toBe(before);
    expect(await storage.coordinators.listAllCoordinatorWorkflowAssociations()).toEqual(full);

    db.exec("DROP TRIGGER refuse");
    await storage.coordinators.saveCoordinatorWorkflowAssociation(record("new"));
    expect(storage.coordinators.coordinatorStoreRevision()).toBe(before! + 1);
    expect(await storage.coordinators.listAllCoordinatorWorkflowAssociations()).toEqual([
      ...full.slice(COORDINATOR_WORKFLOW_CLEANUP_BATCH),
      record("new"),
    ]);
  });

  test("two backends changing different records at once keep both changes", async () => {
    const directory = await dataDir();
    seedStore(directory, "coordinators.json", formerStore(records(20)));
    const backends = [await open(directory), await open(directory)];
    await Promise.all(
      Array.from({ length: 20 }, async (_, index) => {
        const { coordinators } = backends[index % 2]!;
        await coordinators.updateCoordinatorWorkflowAssociation(`r-${index}`, (item) => {
          item.lastNotifiedRevision = index;
          return true;
        });
        await coordinators.saveCoordinatorWorkflowAssociation(record(`new-${index}`));
      }),
    );
    for (const { coordinators } of backends) {
      const all = await coordinators.listAllCoordinatorWorkflowAssociations();
      expect(all.slice(0, 20).map((item) => item.lastNotifiedRevision)).toEqual(
        Array.from({ length: 20 }, (_, index) => index),
      );
      expect(new Set(all.slice(20).map((item) => item.id)).size).toBe(20);
    }
  });

  test("every mutation saves all it changed", async () => {
    const directory = await dataDir();
    seedStore(directory, "coordinators.json", {
      ...formerStore(
        [
          record("node-1", { nodeId: "node" }),
          record("node-2", {
            nodeId: "node",
            delegation: { requestedAt: OLD, workerTabId: "tab", state: "running" },
          }),
          record("graph", { kind: "graph-run", resourceId: "run", delegation: undefined }),
          record("review", {
            kind: "multi-review",
            nodeId: "other",
            resourceId: "shared",
            delegation: undefined,
          }),
          record("plain", { delegation: undefined }),
        ],
        [receipt("done", { action: "delegate-project-work", result: { homeReports: true } })],
      ),
    });
    const storage = await open(directory);
    const { coordinators } = storageInternals(storage).repos;
    // After each save the committed store must equal what the mutation left in memory.
    const internals = coordinators as unknown as {
      saveCoordinatorChange(store: CoordinatorStore, change: unknown): Promise<void>;
    };
    const save = internals.saveCoordinatorChange.bind(coordinators);
    let saves = 0;
    internals.saveCoordinatorChange = async (store, change) => {
      await save(store, change);
      expect(await coordinators.loadCoordinatorStore()).toEqual(
        JSON.parse(JSON.stringify(store)) as CoordinatorStore,
      );
      saves += 1;
    };
    const saved = async (run: () => Promise<unknown>, count = 1) => {
      const before = saves;
      await run();
      expect(saves - before).toBe(count);
    };

    const reserve = (id: string, extra: Partial<CoordinatorWorkflowAssociation> = {}) =>
      coordinators.reserveCoordinatorWorkflowAssociation(
        record(id, { delegation: undefined, ...extra }),
      );
    await saved(() => reserve("one"));
    await saved(() => reserve("one"));
    await saved(() => coordinators.completeCoordinatorWorkflowAssociation("one", "environment"));
    await saved(() => reserve("two"));
    await saved(() => coordinators.releasePendingCoordinatorWorkflowAssociation("two"));
    await saved(() => reserve("joins", { kind: "multi-review", nodeId: "other" }));
    await saved(() => coordinators.completeCoordinatorWorkflowAssociation("joins", "shared"));
    await saved(() =>
      coordinators.addCoordinatorWorkflowRequestAlias(
        "one",
        "coordinator-p1",
        "main",
        "alias",
        "hash",
      ),
    );
    await saved(() =>
      coordinators.saveCoordinatorWorkflowAssociations([record("b1"), record("b2")]),
    );
    const admission = new WorkerTabCloseAdmission();
    await saved(() => coordinators.openCoordinatorDelegation(admission, "one", "tab-1"));
    await saved(() => coordinators.closeCoordinatorDelegation("one", "completed"));
    await saved(() => coordinators.prepareCoordinatorDelegationWake("one", "notice"));
    await saved(() => coordinators.markCoordinatorDelegationWoken("one"));
    await saved(() => coordinators.openCoordinatorDelegation(admission, "plain", "tab-2"));
    await saved(() => coordinators.markCoordinatorDelegationWakeFailed("plain"));
    await saved(() => coordinators.releaseCoordinatorNodeWorkflows("node", "forgotten"));
    await saved(() => coordinators.markCoordinatorNodeReleaseNotified(["node-1", "node-2"]));
    await saved(() => coordinators.markCoordinatorWorkflowNotified("review", 4));
    await saved(() =>
      coordinators.recordGraphEnvironmentCreation({
        id: "run",
        projectId: "p1",
        environmentId: "created",
        launch: { create: {}, requestedBy: "coordinator" },
      } as never),
    );
    await saved(() =>
      coordinators.updateCoordinatorWorkflowAssociations(
        ["b1", "b2", "missing"].map((associationId) => ({
          associationId,
          mutate: (item) => {
            item.lastNotifiedRevision = 1;
            return true;
          },
        })),
      ),
    );
    const follow = {
      projectId: "p1",
      coordinatorId: "coordinator-p1",
      environmentId: "environment",
      source: "create_pr" as never,
    };
    await saved(() =>
      coordinators.followCoordinatorPullRequest({ ...follow, requestId: "pr-1", prUrl: "url" }),
    );
    await saved(() => coordinators.followCoordinatorPullRequest({ ...follow, requestId: "pr-2" }));
    // Ends the first follow and starts another in one write.
    await saved(() =>
      coordinators.followCoordinatorPullRequest({
        ...follow,
        requestId: "pr-3",
        publication: { tabId: "pr-tab", requestedAt: OLD },
      }),
    );
    const input = {
      coordinatorId: "coordinator-p1",
      projectId: "p1",
      conversationId: "main",
      action: "launch-terminal" as const,
      payloadHash: "hash",
    };
    await saved(() => coordinators.admitCoordinatorActionReceipt({ ...input, requestId: "a" }));
    await saved(() => coordinators.completeCoordinatorActionReceipt("coordinator-p1", "a", {}));
    await saved(() => coordinators.admitCoordinatorActionReceipt({ ...input, requestId: "b" }));
    await saved(() => coordinators.releaseCoordinatorActionReceipt("coordinator-p1", "b"));
    await saved(() =>
      coordinators.recordHomeWork("coordinator-p1", "done", {
        kind: "report",
        messageId: "m1",
        status: "progress",
      }),
    );
    await saved(() => coordinators.mutateCoordinatorWorkspace("p1", () => null));
  });

  test("a record cleared by the change that also edited it stays removed", () => {
    const edited = record("edited");
    const store = { workspaces: {} } as CoordinatorStore;
    expect(
      coordinatorChangeRows(store, { workflows: [edited], removedWorkflows: [edited] }),
    ).toEqual([{ collection: "workflows", key: "edited", value: undefined }]);
  });

  test("a store this version cannot read is replaced whole, not merged into", async () => {
    const directory = await dataDir();
    seedStore(directory, "coordinators.json", { ...formerStore(records(2)), version: 999 });
    const { coordinators } = await open(directory);
    expect(await coordinators.listAllCoordinatorWorkflowAssociations()).toEqual([]);
    await coordinators.saveCoordinatorWorkflowAssociation(record("new"));
    expect(readStoredCoordinatorWorkflows(directory)).toEqual([record("new")]);
  });

  test("records left as an array are refused rather than read as none", async () => {
    const directory = await dataDir();
    const storage = await open(directory);
    storageDatabase(storage).writeStore("coordinators", formerStore(records(2)));
    await expect(
      storage.coordinators.saveCoordinatorWorkflowAssociation(record("new")),
    ).rejects.toThrow("unsupported layout");
  });
});

async function readRetiredCopy(directory: string) {
  const archive = path.join(directory, LEGACY_JSON_DIRECTORY);
  const [stamp] = await fs.readdir(archive);
  return JSON.parse(await fs.readFile(path.join(archive, stamp!, "coordinators.json"), "utf8")) as {
    workspaces: Record<string, unknown>;
    workflows: CoordinatorWorkflowAssociation[];
    actionReceipts: CoordinatorActionReceipt[];
  };
}

test("a receipt update takes the superseded receipt out of retired JSON copies", async () => {
  const directory = await dataDir();
  const handoff = receipt("handoff", {
    action: "delegate-project-work",
    result: { homeReports: true },
    homeWork: { status: "progress", latestMessageId: "message-1", questions: [] },
  });
  const former = formerStore([record("kept")], [handoff, receipt("kept")]);
  writeLegacyStore(directory, "coordinators.json", former);
  const storage = await open(directory);
  const { coordinators } = storageInternals(storage).repos;

  // A save that removes nothing leaves the copy as it was archived.
  await coordinators.markCoordinatorWorkflowNotified("kept", 4);
  expect(await readRetiredCopy(directory)).toEqual(former as never);

  await coordinators.recordHomeWork("coordinator-p1", "handoff", {
    kind: "report",
    messageId: "message-2",
    status: "progress",
  });
  const retired = await readRetiredCopy(directory);
  expect(retired.actionReceipts).toEqual([receipt("kept")]);
  expect(retired.workflows).toEqual([record("kept")]);
  const [stored] = await coordinators.homeHandoffs("coordinator-p1", "main");
  expect(stored!.homeWork!.latestMessageId).toBe("message-2");
});

test("retired JSON copies lose only what a change removed", async () => {
  const directory = await dataDir();
  const kept = record("kept");
  writeLegacyStore(
    directory,
    "coordinators.json",
    formerStore(
      [kept, record("dropped", { projectId: "p2" }), record("edited")],
      [receipt("kept"), receipt("dropped", { projectId: "p2" })],
    ),
  );
  const storage = await open(directory);
  await storage.coordinators.updateCoordinatorWorkflowAssociation("edited", (item) => {
    delete item.payloadHash;
    return true;
  });
  await storage.coordinators.deleteCoordinatorByProject("p2");

  const { payloadHash: _dropped, ...edited } = record("edited");
  const archived = await readRetiredCopy(directory);
  expect(archived.workflows).toEqual([kept, edited]);
  expect(archived.actionReceipts).toEqual([receipt("kept")]);
  expect(Object.keys(archived.workspaces)).toEqual(["p1"]);
  expect(await storage.coordinators.listAllCoordinatorWorkflowAssociations()).toEqual([
    kept,
    edited,
  ]);
});

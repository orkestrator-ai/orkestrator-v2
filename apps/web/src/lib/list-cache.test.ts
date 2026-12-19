/**
 * The sealed list cache (plan item 2005, PL-1): what it seals, what it keeps,
 * its bounds, and how it opens into a scope and is taken back.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { clearProtectedRichContent } from "@/lib/chat/rich-content-reset";
import { provisionalBackendId, type BackendId } from "@orkestrator/protocol/federation";
import {
  captureListCache,
  configureListCache,
  createListCacheStore,
  importListCacheKey,
  LIST_CACHE_VERSION,
  ListCacheTooLargeError,
  listCacheOpening,
  openListCache,
  openSealedListCache,
  parseListCachePayload,
  sealListCache,
  startListCacheWriter,
  undoListCache,
  type ListCachePayload,
  type SealedListCacheEntry,
} from "./list-cache";
import {
  heldListParts,
  listPartRevisionFor,
  pipelineListTokens,
  recordListPart,
} from "./list-revisions";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import {
  memorySnapshotBackend,
  type MemorySnapshotBackend,
  type SnapshotBackend,
} from "@/lib/node-scope/snapshot-store";
import { markScopeResyncing, noteAuthoritativeRead } from "@/lib/node-scope/snapshot-sync";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { buildPipelineStore, type BuildPipeline } from "@/stores/buildPipelineStore";
import { environmentStore } from "@/stores/environmentStore";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { Environment } from "@/types";

const LEAF = "bk_leaf" as BackendId;
const KNOWLEDGE = { generation: "a".repeat(32), revision: "b".repeat(32) };

function environment(id: string, projectId = "project-1", order = 0): Environment {
  return {
    id,
    projectId,
    name: id,
    branch: `feature/${id}`,
    containerId: null,
    status: "running",
    prUrl: null,
    prState: null,
    hasMergeConflicts: null,
    createdAt: "2026-11-02T10:00:00.000Z",
    networkAccessMode: "full",
    order,
    environmentType: "local",
    worktreePath: `/srv/worktrees/${id}`,
  } as unknown as Environment;
}

function pipeline(id = "pipeline-1", backendRevision = 3): BuildPipeline {
  return {
    id,
    taskId: "task-1",
    projectId: "project-1",
    environmentId: "env-1",
    environmentType: "local",
    agentType: "codex",
    phase: "building",
    sessions: [
      {
        phase: "build",
        iteration: 0,
        sessionKey: "session-1",
        sdkSessionId: "sdk-1",
        status: "idle",
        startedAt: "2026-07-29T00:00:00.000Z",
        label: "Build",
        messages: [{ id: "message-1", text: "TRANSCRIPT-BODY" }],
        messageRevision: 4,
      },
    ],
    currentSessionIndex: 0,
    iteration: 0,
    maxIterations: 3,
    createdAt: "2026-07-29T00:00:00.000Z",
    taskTitle: "Task",
    taskSnapshot: {
      title: "Task",
      description: "the ticket text",
      acceptanceCriteria: "",
      comments: [],
      images: [],
    },
    backendRevision,
    controller: "backend",
  } as unknown as BuildPipeline;
}

const rawKey = () => randomBytes(32).toString("base64url");

let windows: WindowScope[];
let backend: MemorySnapshotBackend;
const restores: Array<() => void> = [];

beforeEach(() => {
  windows = [];
  backend = memorySnapshotBackend();
  restores.push(configureListCache(createListCacheStore(backend)));
});

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  for (const windowScope of windows.splice(0)) windowScope.dispose();
});

function openLeaf(key: string, nodeId: BackendId = LEAF) {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  const client = new FakeNodeClient({
    nodeId,
    invoke: { get_list_cache_key: () => ({ key }) },
  });
  return { scope: windowScope.open({ role: "leaf", client }), client };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Wait, in real time, until `condition` holds or `timeoutMs` passes; the
 * caller asserts afterwards. The writer runs on a 5 ms interval, and a fixed
 * count of zero-delay turns is no clock: on Bun 1.5 thirty of them finish
 * before its next tick is due.
 */
async function eventually(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await condition()) && performance.now() < deadline) await sleep(1);
}

/** Several writer intervals of real time, for asserting a write did NOT happen. */
const WRITER_INTERVALS = 25;

function payloadOf(...rows: Environment[]): ListCachePayload {
  return {
    version: LIST_CACHE_VERSION,
    environments: [{ projectId: "project-1", ...KNOWLEDGE, rows }],
    pipelines: [],
  };
}

function entry(nodeId: string, bytes: number, savedAt = 1): SealedListCacheEntry {
  return {
    version: LIST_CACHE_VERSION,
    nodeId,
    savedAt,
    iv: "AAAAAAAAAAAAAAAA",
    data: "x".repeat(bytes),
    compressed: false,
  };
}

describe("sealing", () => {
  test("a sealed payload opens with its key and node, and only with them", async () => {
    const key = await importListCacheKey(rawKey());
    const payload = payloadOf(environment("env-1"));
    const sealed = await sealListCache(payload, key, LEAF, 42);

    expect(sealed).toMatchObject({ version: LIST_CACHE_VERSION, nodeId: LEAF, savedAt: 42 });
    expect(JSON.stringify(sealed)).not.toContain("/srv/worktrees");
    expect(await openSealedListCache(sealed, key)).toEqual(payload);
    // Another backend process's key.
    expect(await openSealedListCache(sealed, await importListCacheKey(rawKey()))).toBeNull();
    // The same body filed under another node.
    expect(await openSealedListCache({ ...sealed, nodeId: "bk_other" }, key)).toBeNull();
    // A damaged body.
    expect(await openSealedListCache({ ...sealed, data: sealed.data.slice(4) }, key)).toBeNull();
  });

  test("a key that is not 32 bytes is refused", async () => {
    await expect(importListCacheKey(randomBytes(16).toString("base64url"))).rejects.toThrow();
  });

  test("a payload of another version or shape does not parse", () => {
    expect(parseListCachePayload(payloadOf(environment("env-1")))).not.toBeNull();
    expect(parseListCachePayload({ ...payloadOf(), version: 2 })).toBeNull();
    expect(parseListCachePayload({ version: LIST_CACHE_VERSION })).toBeNull();
    expect(
      parseListCachePayload({
        version: LIST_CACHE_VERSION,
        environments: [{ projectId: "project-1", rows: [] }],
        pipelines: [],
      }),
    ).toBeNull();
  });
});

describe("the bounded store", () => {
  test("refuses an entry larger than one node's bound", async () => {
    const store = createListCacheStore(memorySnapshotBackend(), { bounds: { perNodeBytes: 200 } });
    await expect(store.write(entry("bk_a", 400))).rejects.toBeInstanceOf(ListCacheTooLargeError);
    expect(await store.entries()).toEqual([]);
  });

  test("evicts the least recently used nodes past the node and byte bounds", async () => {
    let clock = 0;
    const store = createListCacheStore(memorySnapshotBackend(), {
      bounds: { maxNodes: 2, totalBytes: 10_000 },
      now: () => (clock += 1),
    });
    await store.write(entry("bk_a", 10));
    await store.write(entry("bk_b", 10));
    // Reading `a` makes `b` the least recently used.
    expect(await store.read("bk_a")).not.toBeNull();
    const written = await store.write(entry("bk_c", 10));
    expect(written.evicted).toEqual(["bk_b"]);
    expect((await store.entries()).map((item) => item.nodeId).sort()).toEqual(["bk_a", "bk_c"]);

    const bytes = createListCacheStore(memorySnapshotBackend(), {
      bounds: { totalBytes: 500 },
    });
    await bytes.write(entry("bk_a", 200));
    expect((await bytes.write(entry("bk_b", 200))).evicted).toEqual(["bk_a"]);
  });

  test("drops an unreadable entry or one filed under another node, and prunes unknown nodes", async () => {
    const storage = memorySnapshotBackend();
    const store = createListCacheStore(storage);
    await storage.write({ nodeId: "bk_a", bytes: 3, savedAt: 1, usedAt: 1 }, "not json");
    expect(await store.read("bk_a")).toBeNull();
    expect(storage.bodies.has("bk_a")).toBe(false);
    await storage.write(
      { nodeId: "bk_b", bytes: 3, savedAt: 1, usedAt: 1 },
      JSON.stringify(entry("bk_other", 4)),
    );
    expect(await store.read("bk_b")).toBeNull();
    expect(storage.bodies.has("bk_b")).toBe(false);

    await store.write(entry("bk_c", 4));
    await store.write(entry("bk_d", 4));
    expect(await store.prune(new Set(["bk_d"]))).toEqual(["bk_c"]);
    expect((await store.entries()).map((item) => item.nodeId)).toEqual(["bk_d"]);
  });
});

describe("capture", () => {
  test("keeps only the parts still at their confirmed revision, without transcripts or the detail marker", () => {
    const { scope } = openLeaf(rawKey());
    const confirmed = environment("env-1", "project-1");
    const changed = environment("env-2", "project-2");
    scope.store(environmentStore).getState().setEnvironments([confirmed, changed]);
    const environments = () => scope.store(environmentStore).getState().environments;
    recordListPart(scope, "environment", "project-1", KNOWLEDGE, [environments()[0]!]);
    recordListPart(scope, "environment", "project-2", KNOWLEDGE, [environments()[1]!]);
    // project-2's row changed after its read: its revision no longer names it.
    scope
      .store(environmentStore)
      .getState()
      .setEnvironments([environments()[0]!, { ...changed, name: "renamed" }]);
    scope.store(buildPipelineStore).getState().replacePipeline(pipeline());
    const stored = Array.from(scope.store(buildPipelineStore).getState().pipelines.values());
    recordListPart(scope, "pipeline", "project-1", KNOWLEDGE, pipelineListTokens(stored));

    const payload = captureListCache(scope);

    expect(payload.environments.map((part) => part.projectId)).toEqual(["project-1"]);
    expect(payload.environments[0]).toMatchObject({ ...KNOWLEDGE, rows: [confirmed] });
    expect(payload.pipelines).toHaveLength(1);
    const row = payload.pipelines[0]!.rows[0]!;
    expect(row.backendRevision).toBe(3);
    expect(row.taskSnapshot.description).toBe("the ticket text");
    const text = JSON.stringify(payload.pipelines);
    expect(text).not.toContain("TRANSCRIPT-BODY");
    expect(text).not.toContain('"messages"');
    expect(row.sessions[0]?.messageRevision).toBe(4);
    expect(text).not.toContain("detailOmitted");
  });

  test("a pipeline list that moved past its revision is not kept", () => {
    const { scope } = openLeaf(rawKey());
    scope.store(buildPipelineStore).getState().replacePipeline(pipeline());
    recordListPart(scope, "pipeline", "project-1", KNOWLEDGE, ["pipeline-1@3"]);
    scope.store(buildPipelineStore).getState().replacePipeline(pipeline("pipeline-1", 4));
    expect(captureListCache(scope).pipelines).toEqual([]);
  });
});

async function seal(key: string, payload: ListCachePayload, nodeId: string = LEAF) {
  const store = createListCacheStore(backend);
  await store.write(await sealListCache(payload, await importListCacheKey(key), nodeId));
  return store;
}

function pipelinePayload(): ListCachePayload {
  return {
    version: LIST_CACHE_VERSION,
    environments: [{ projectId: "project-1", ...KNOWLEDGE, rows: [environment("env-1")] }],
    pipelines: [{ projectId: "project-1", ...KNOWLEDGE, rows: [pipeline()] }],
  };
}

async function opened(scope: NodeScope, store = createListCacheStore(backend)) {
  openListCache(scope, LEAF, { store });
  const opening = listCacheOpening(scope);
  expect(opening).not.toBeNull();
  await opening;
  expect(listCacheOpening(scope)).toBeNull();
}

describe("opening", () => {
  test("installs the kept lists with their revisions, pipelines marked as list rows", async () => {
    const key = rawKey();
    const store = await seal(key, pipelinePayload());
    const { scope } = openLeaf(key);

    await opened(scope, store);

    const environments = scope.store(environmentStore).getState();
    expect(environments.environments.map((row) => row.id)).toEqual(["env-1"]);
    // Not an authoritative read: the boot read still confirms the list.
    expect(environments.authoritativeProjectIds.has("project-1")).toBe(false);
    expect(
      listPartRevisionFor(scope, "environment", "project-1", environments.environments),
    ).toEqual(KNOWLEDGE);
    const installed = scope.store(buildPipelineStore).getState().pipelines.get("pipeline-1");
    expect((installed as { detailOmitted?: boolean } | undefined)?.detailOmitted).toBe(true);
    expect(listPartRevisionFor(scope, "pipeline", "project-1", ["pipeline-1@3"])).toEqual(
      KNOWLEDGE,
    );
  });

  test("never replaces environments an authoritative read already installed", async () => {
    const key = rawKey();
    const store = await seal(key, pipelinePayload());
    const { scope } = openLeaf(key);
    const read = environment("env-9");
    scope.store(environmentStore).getState().setEnvironments([read]);
    noteAuthoritativeRead(scope, "environment");

    await opened(scope, store);

    expect(scope.store(environmentStore).getState().environments).toEqual([read]);
    expect(heldListParts(scope, "environment")).toEqual([]);
  });

  test("an entry sealed by an earlier backend process is dropped and installs nothing", async () => {
    const store = await seal(rawKey(), pipelinePayload());
    const { scope } = openLeaf(rawKey());

    await opened(scope, store);

    expect(scope.store(environmentStore).getState().environments).toEqual([]);
    expect(scope.store(buildPipelineStore).getState().pipelines.size).toBe(0);
    expect(backend.bodies.has(LEAF)).toBe(false);
  });

  test("an open past its budget installs nothing, and the boot reads stop waiting", async () => {
    const key = rawKey();
    await seal(key, pipelinePayload());
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow: SnapshotBackend = {
      ...backend,
      read: async (nodeId) => {
        await held;
        return backend.read(nodeId);
      },
    };
    const { scope } = openLeaf(key);
    openListCache(scope, LEAF, { store: createListCacheStore(slow), budgetMs: 5 });

    await listCacheOpening(scope);
    expect(listCacheOpening(scope)).toBeNull();
    release();
    for (let round = 0; round < 10; round += 1) await flush();

    expect(scope.store(environmentStore).getState().environments).toEqual([]);
    expect(scope.store(buildPipelineStore).getState().pipelines.size).toBe(0);
  });

  test("undo takes back the pipelines it installed and every part it recorded", async () => {
    const key = rawKey();
    const store = await seal(key, pipelinePayload());
    const { scope } = openLeaf(key);
    await opened(scope, store);

    undoListCache(scope);

    expect(scope.store(buildPipelineStore).getState().pipelines.size).toBe(0);
    expect(heldListParts(scope, "environment")).toEqual([]);
    expect(heldListParts(scope, "pipeline")).toEqual([]);
  });

  test("with no store there is nothing to wait for", () => {
    restores.push(configureListCache(null));
    const { scope } = openLeaf(rawKey());
    openListCache(scope, LEAF);
    expect(listCacheOpening(scope)).toBeNull();
  });
});

describe("the writer", () => {
  async function confirmedScope(nodeId: BackendId = LEAF, key = rawKey()) {
    const { scope } = openLeaf(key, nodeId);
    scope
      .store(environmentStore)
      .getState()
      .setEnvironments([environment("env-1")]);
    recordListPart(
      scope,
      "environment",
      "project-1",
      KNOWLEDGE,
      scope.store(environmentStore).getState().environments,
    );
    return scope;
  }

  async function runWriter(scope: NodeScope) {
    const stop = startListCacheWriter(scope, { firstWriteMs: 0 });
    for (let round = 0; round < 20; round += 1) await flush();
    stop();
    for (let round = 0; round < 5; round += 1) await flush();
  }

  test("writes a live scope's confirmed lists, sealed", async () => {
    const scope = await confirmedScope();
    await runWriter(scope);
    const body = backend.bodies.get(LEAF);
    expect(body).toBeDefined();
    expect(body).not.toContain("/srv/worktrees");
  });

  test.each([
    ["node", false],
    ["window", false],
    ["node", true],
    ["window", true],
  ] as const)(
    "a %s clear fences a paused write (environments-only fallback: %s)",
    async (target, fallback) => {
      const key = rawKey();
      const scope = await confirmedScope(LEAF, key);
      scope.store(buildPipelineStore).getState().replacePipeline(pipeline());
      recordListPart(scope, "pipeline", "project-1", KNOWLEDGE, ["pipeline-1@3"]);
      const store = createListCacheStore(backend);
      const restoreStore = configureListCache(store);
      restores.push(restoreStore);
      await store.write(
        await sealListCache(
          payloadOf(environment("previous")),
          await importListCacheKey(key),
          LEAF,
        ),
      );
      const write = spyOn(store, "write");
      if (fallback) write.mockRejectedValueOnce(new ListCacheTooLargeError(200, 100));
      const encrypt = crypto.subtle.encrypt.bind(crypto.subtle);
      const release = Promise.withResolvers<void>();
      const paused = Promise.withResolvers<void>();
      let count = 0;
      const spy = spyOn(crypto.subtle, "encrypt").mockImplementation(async (...args) => {
        count++;
        if (count === (fallback ? 2 : 1)) {
          paused.resolve();
          await release.promise;
        }
        return encrypt(...args);
      });
      const stop = startListCacheWriter(scope, { store, firstWriteMs: 0, intervalMs: 5 });
      try {
        await paused.promise;
        clearProtectedRichContent("credentials", target === "node" ? { nodeId: LEAF } : {});
        await eventually(() => !backend.bodies.has(LEAF));
        expect(backend.bodies.has(LEAF)).toBe(false);
        release.resolve();
        // The paused write finishes and later ticks run: none may write.
        await sleep(WRITER_INTERVALS);
        await flush();
        expect(write).toHaveBeenCalledTimes(fallback ? 1 : 0);
        expect(backend.bodies.has(LEAF)).toBe(false);
        const next = openLeaf(key).scope;
        openListCache(next, LEAF, { store });
        await listCacheOpening(next);
        expect(next.store(environmentStore).getState().environments).toEqual([]);
        expect(scope.store(environmentStore).getState().environments).toHaveLength(1);
        // A new authorized observation enables persistence again.
        recordListPart(
          scope,
          "environment",
          "project-1",
          KNOWLEDGE,
          scope.store(environmentStore).getState().environments,
        );
        await eventually(() => backend.bodies.has(LEAF));
        expect(backend.bodies.has(LEAF)).toBe(true);
      } finally {
        release.resolve();
        stop();
        spy.mockRestore();
        write.mockRestore();
      }
    },
  );

  test("clearing during key retrieval prevents a pending open from installing old rows", async () => {
    const key = rawKey();
    const store = await seal(key, payloadOf(environment("previous")));
    restores.push(configureListCache(store));
    const { scope, client } = openLeaf(key);
    const release = Promise.withResolvers<{ key: string }>();
    const requested = Promise.withResolvers<void>();
    const invoke = client.invokeRaw.bind(client);
    client.invokeRaw = async <T>(command: string) => {
      if (command !== "get_list_cache_key") return invoke<T>(command);
      requested.resolve();
      return release.promise as Promise<T>;
    };
    openListCache(scope, LEAF, { store });
    await requested.promise;
    clearProtectedRichContent("credentials", { nodeId: LEAF });
    for (let round = 0; round < 30 && backend.bodies.has(LEAF); round += 1) await flush();
    release.resolve({ key });
    await listCacheOpening(scope);

    expect(backend.bodies.has(LEAF)).toBe(false);
    expect(scope.store(environmentStore).getState().environments).toEqual([]);
  });

  test("writes nothing for a scope still showing its snapshot", async () => {
    const scope = await confirmedScope();
    markScopeResyncing(scope, 1);
    await runWriter(scope);
    expect(backend.bodies.size).toBe(0);
  });

  test("writes nothing under an id the backend has not proved", async () => {
    const nodeId = provisionalBackendId("saved-entry");
    const scope = await confirmedScope(nodeId);
    await runWriter(scope);
    expect(backend.bodies.size).toBe(0);
  });
});

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createDefaultAppConfig } from "@orkestrator/protocol/app-config-defaults";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  installControlledTimeout,
  type ControlledTimeout,
} from "../../../../tests/helpers/controlled-timeout";
import { clearProtectedRichContent } from "@/lib/chat/rich-content-reset";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { snapshotLayoutReplica } from "@/lib/node-scope/snapshot-layout";
import {
  createNodeSnapshotStore,
  memorySnapshotBackend,
  type MemorySnapshotBackend,
  type NodeSnapshot,
  type NodeSnapshotStore,
} from "@/lib/node-scope/snapshot-store";
import { noteAuthoritativeRead, scopeSnapshotSync } from "@/lib/node-scope/snapshot-sync";
import { WindowScope } from "@/lib/node-scope/window-scope";
import type { PortalState } from "@/lib/portal/portal-store";
import { requestResourceResync, resetResourceSync } from "@/lib/resource-sync";
import { startStoreResourceSync, STORE_RESOURCE_HANDLERS } from "@/lib/store-resource-sync";
import { configStore } from "@/stores/configStore";
import { environmentStore } from "@/stores/environmentStore";
import { paneLayoutStore } from "@/stores/paneLayoutStore";
import { projectStore } from "@/stores/projectStore";
import { uiStore } from "@/stores/uiStore";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { listRevisionFor, recordListRevision } from "@/lib/list-revisions";
import type { AppConfig, Environment, Project } from "@/types";
import type { TabInfo } from "@/types/paneLayout";
import {
  captureNodeSnapshot,
  capturePaneShape,
  clearAllNodeSnapshots,
  clearNodeSnapshot,
  configureNodeSnapshots,
  hydrateScopeFromSnapshot,
  readNodeSnapshot,
  startNodeSnapshotWriter,
  startSnapshotRegistryWatch,
} from "./node-snapshots";

const LEAF = "bk_leaf" as BackendId;

const project: Project = {
  id: "project-1",
  name: "Checkout",
  gitUrl: "https://SECRET-TOKEN@github.com/acme/checkout.git",
  localPath: "/srv/checkout",
  addedAt: "2026-11-01T10:00:00.000Z",
  order: 0,
};

/** An environment record as the node answers it, prompt and all. */
const environment = {
  id: "env-1",
  projectId: project.id,
  name: "feature",
  branch: "feature/x",
  containerId: null,
  status: "running",
  prUrl: null,
  prState: null,
  hasMergeConflicts: null,
  createdAt: "2026-11-02T10:00:00.000Z",
  networkAccessMode: "full",
  order: 0,
  environmentType: "local",
  projectHome: false,
  initialPrompt: "SECRET-PROMPT build the thing",
  initialPromptAttachments: [{ type: "image", base64Data: "SECRET-ATTACHMENT" }],
  worktreePath: "/srv/worktrees/SECRET-PATH",
  setupSessionId: "SECRET-SETUP",
  agentSettings: { defaultAgent: "claude" },
} as unknown as Environment;

let windows: WindowScope[];
let backend: MemorySnapshotBackend;
let store: NodeSnapshotStore;
let restore: () => void;
const timers: ControlledTimeout[] = [];

function openLeaf(nodeId: BackendId = LEAF, invoke: Record<string, unknown> = {}) {
  const windowScope = new WindowScope();
  windows.push(windowScope);
  const client = new FakeNodeClient({ nodeId, invoke });
  return { scope: windowScope.open({ role: "leaf", client }), client };
}

/** The node's lists as an authoritative read leaves them. */
function loadAuthoritative(scope: NodeScope) {
  scope.store(projectStore).getState().setProjects([project]);
  scope.store(environmentStore).getState().setEnvironments([environment]);
  noteAuthoritativeRead(scope, "environment");
  const config = createDefaultAppConfig() as AppConfig;
  config.global.reviewInstruction = "SECRET-INSTRUCTION review carefully";
  config.repositories[project.id] = { defaultBranch: "main", prBaseBranch: "develop" };
  scope.store(configStore).getState().setConfig(config);
  scope.store(uiStore).setState({ selectedProjectId: project.id, selectedEnvironmentId: "env-1" });
  scope.store(paneLayoutStore).setState({
    environments: new Map([
      [
        "env-1",
        {
          root: {
            kind: "leaf",
            id: "pane-1",
            tabs: [
              {
                id: "tab-1",
                type: "agent-native",
                displayTitle: "SECRET-TAB-TITLE",
                nativeAgentData: { platform: "claude", sessionId: "SECRET-SESSION" },
                initialPrompt: "SECRET-TAB-PROMPT",
                fileData: { path: "a.ts", content: "SECRET-FILE" },
              } as unknown as TabInfo,
            ],
            activeTabId: "tab-1",
          },
          activePaneId: "pane-1",
          containerId: null,
        },
      ],
    ]),
  });
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  windows = [];
  backend = memorySnapshotBackend();
  store = createNodeSnapshotStore(backend);
  restore = configureNodeSnapshots(store);
});

afterEach(() => {
  for (const timer of timers.splice(0)) timer.restore();
  restore();
  for (const windowScope of windows.splice(0)) windowScope.dispose();
});

describe("capture: list metadata only (invariant 12)", () => {
  test("a captured and stored snapshot carries no prompt, file, terminal or credential", async () => {
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    const snapshot = captureNodeSnapshot(scope, 5_000);
    await store.write(snapshot);
    const body = backend.bodies.get(LEAF)!;
    expect(body).not.toContain("SECRET");
    expect(snapshot.projects[0]?.gitUrl).toBe("https://github.com/acme/checkout.git");
    expect(snapshot.environments[0]).toEqual({
      id: "env-1",
      projectId: project.id,
      name: "feature",
      branch: "feature/x",
      containerId: null,
      status: "running",
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: "2026-11-02T10:00:00.000Z",
      networkAccessMode: "full",
      order: 0,
      environmentType: "local",
      projectHome: false,
    });
    // The selected environment's layout also keeps its shape: tab types, never titles (3003).
    expect(snapshot.paneLayouts).toEqual([
      {
        environmentId: "env-1",
        activePaneId: "pane-1",
        activeTabId: "tab-1",
        tabIds: ["tab-1"],
        shape: [
          {
            kind: "leaf",
            id: "pane-1",
            active: 0,
            tabs: [{ type: "agent-native", platform: "claude" }],
          },
        ],
      },
    ]);
    expect(snapshot.config?.repositories).toEqual([
      { projectId: project.id, defaultBranch: "main", prBaseBranch: "develop" },
    ]);
    expect(snapshot.selection).toEqual({ projectId: project.id, environmentId: "env-1" });
  });

  test("only the selected environment's layout keeps a shape, splits included (3003)", () => {
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    const tab = (id: string, type: string) => ({ id, type }) as unknown as TabInfo;
    const layouts = new Map(scope.store(paneLayoutStore).getState().environments);
    layouts.set("env-1", {
      root: {
        kind: "split",
        id: "split-1",
        direction: "vertical",
        depth: 1,
        sizes: [70, 30],
        children: [
          {
            kind: "leaf",
            id: "top",
            tabs: [tab("a", "plain"), tab("b", "file")],
            activeTabId: "b",
          },
          { kind: "leaf", id: "bottom", tabs: [tab("c", "not-a-tab-type")], activeTabId: "c" },
        ],
      },
      activePaneId: "top",
      containerId: null,
    });
    layouts.set("env-2", {
      root: { kind: "leaf", id: "other", tabs: [tab("d", "plain")], activeTabId: "d" },
      activePaneId: "other",
      containerId: null,
    });
    scope.store(paneLayoutStore).setState({ environments: layouts });
    const snapshot = captureNodeSnapshot(scope, 5_000);
    const selected = snapshot.paneLayouts.find((layout) => layout.environmentId === "env-1");
    expect(selected?.shape).toEqual([
      { kind: "split", direction: "vertical", sizes: [70, 30] },
      { kind: "leaf", id: "top", active: 1, tabs: [{ type: "plain" }, { type: "file" }] },
      { kind: "leaf", id: "bottom", active: null, tabs: [] },
    ]);
    const other = snapshot.paneLayouts.find((layout) => layout.environmentId === "env-2");
    expect(other).toBeDefined();
    expect("shape" in other!).toBe(false);
  });

  test("a pane tree past the shape bounds is captured without a shape", () => {
    const tabs = Array.from({ length: 65 }, (_, index) => ({ id: `t${index}`, type: "plain" }));
    expect(
      capturePaneShape({
        kind: "leaf",
        id: "p",
        tabs: tabs as unknown as TabInfo[],
        activeTabId: null,
      }),
    ).toBeNull();
  });

  test("captures visible tabs and keeps embedded agents in tab ID metadata", () => {
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    const leaf = {
      kind: "leaf" as const,
      id: "pane-1",
      tabs: [
        { id: "design", type: "design-canvas" },
        { id: "embedded", type: "agent-native", embeddedIn: "design" },
        { id: "shell", type: "plain" },
      ] as TabInfo[],
      activeTabId: "shell",
    };
    scope.store(paneLayoutStore).setState({
      environments: new Map([["env-1", { root: leaf, activePaneId: leaf.id, containerId: null }]]),
    });
    expect(captureNodeSnapshot(scope).paneLayouts[0]).toEqual({
      environmentId: "env-1",
      activePaneId: "pane-1",
      activeTabId: "shell",
      tabIds: ["design", "embedded", "shell"],
      shape: [
        {
          kind: "leaf",
          id: "pane-1",
          active: 1,
          tabs: [{ type: "design-canvas" }, { type: "plain" }],
        },
      ],
    });
    expect(capturePaneShape({ ...leaf, activeTabId: "embedded" })?.[0]).toMatchObject({
      active: 0,
    });
  });

  test("draws a project home's tabs only when Home was the visible project surface", async () => {
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    scope
      .store(environmentStore)
      .getState()
      .setEnvironments([{ ...environment, projectHome: true }]);
    const ui = scope.store(uiStore);
    ui.setState({ projectBoardTab: "kanban" });
    const board = captureNodeSnapshot(scope);
    expect(board.paneLayouts[0]?.shape).toBeUndefined();
    expect(board.paneLayouts[0]?.tabIds).toEqual(["tab-1"]);
    expect(snapshotLayoutReplica(board)).toBeNull();

    ui.setState({ projectBoardTab: "home" });
    const home = captureNodeSnapshot(scope);
    expect(home.selection.projectHomeVisible).toBe(true);
    await store.write(home);
    const saved = await store.read(LEAF);
    expect(saved && snapshotLayoutReplica(saved)).not.toBeNull();
    // A snapshot from before the visibility flag cannot prove the Home tabs were shown.
    expect(
      snapshotLayoutReplica({
        ...home,
        selection: { projectId: project.id, environmentId: "env-1" },
      }),
    ).toBeNull();
  });

  test("a config the node has not answered yet is not captured", () => {
    const { scope } = openLeaf();
    expect(captureNodeSnapshot(scope).config).toBeNull();
  });
});

function savedSnapshot(nodeId: BackendId = LEAF): NodeSnapshot {
  const { scope } = openLeaf(nodeId);
  loadAuthoritative(scope);
  return captureNodeSnapshot(scope, 9_000);
}

describe("hydration", () => {
  test("fills a new scope's empty stores without claiming they loaded, and marks it resyncing", () => {
    const snapshot = savedSnapshot();
    const { scope } = openLeaf();
    expect(hydrateScopeFromSnapshot(scope, snapshot)).toBe(true);
    const projects = scope.store(projectStore).getState();
    expect(projects.projects.map((p) => p.name)).toEqual(["Checkout"]);
    expect(projects.hasLoaded).toBe(false);
    expect(
      scope
        .store(environmentStore)
        .getState()
        .environments.map((e) => e.id),
    ).toEqual(["env-1"]);
    const config = scope.store(configStore).getState();
    expect(config.hasLoaded).toBe(false);
    expect(config.config.repositories[project.id]?.prBaseBranch).toBe("develop");
    // The pane layout is the node's; only the preview reads its ids.
    expect(scope.store(paneLayoutStore).getState().environments.size).toBe(0);
    expect(scopeSnapshotSync(scope).get()).toEqual({
      state: "resyncing",
      savedAt: 9_000,
      pending: ["project", "environment", "config"],
    });
  });

  test("authoritative data wins: a scope whose projects arrived is not hydrated", () => {
    const snapshot = savedSnapshot();
    const { scope } = openLeaf();
    scope.store(projectStore).getState().setProjects([]);
    expect(hydrateScopeFromSnapshot(scope, snapshot)).toBe(false);
    expect(scopeSnapshotSync(scope).get().state).toBe("live");
  });

  test("another node's snapshot is never hydrated", () => {
    const snapshot = savedSnapshot("bk_other" as BackendId);
    const { scope } = openLeaf();
    expect(hydrateScopeFromSnapshot(scope, snapshot)).toBe(false);
    expect(scope.store(projectStore).getState().projects).toEqual([]);
  });

  test("stale marker then live: the scope's own resync replaces the snapshot", async () => {
    const snapshot = savedSnapshot();
    let answerProjects!: (projects: Project[]) => void;
    const { scope } = openLeaf();
    hydrateScopeFromSnapshot(scope, snapshot);
    const renamed = { ...project, name: "Checkout (renamed)" };
    const stop = startStoreResourceSync(
      {
        getProjects: () =>
          new Promise<Project[]>((resolve) => {
            answerProjects = resolve;
          }),
        getEnvironmentSnapshots: async () => [{ ...environment, name: "feature (now)" }],
        getConfig: async () => createDefaultAppConfig() as AppConfig,
      },
      {
        scope,
        handlers: STORE_RESOURCE_HANDLERS.filter((entry) =>
          ["projects", "environments", "config"].includes(entry.name),
        ),
      },
    );
    try {
      requestResourceResync(scope);
      await flush();
      // The read is out; the snapshot is still what the scope shows.
      expect(scope.store(projectStore).getState().projects[0]?.name).toBe("Checkout");
      expect(scopeSnapshotSync(scope).get().state).toBe("resyncing");
      answerProjects([renamed]);
      await flush();
      await flush();
      expect(scope.store(projectStore).getState().projects[0]?.name).toBe("Checkout (renamed)");
      expect(scope.store(environmentStore).getState().environments[0]?.name).toBe("feature (now)");
      expect(scopeSnapshotSync(scope).get()).toEqual({ state: "live" });
    } finally {
      stop();
      resetResourceSync(scope);
    }
  });
});

describe("list revisions (UI-performance item 2005)", () => {
  const knowledge = { generation: "a".repeat(32), revision: "b".repeat(32) };
  const clean: Project = { ...project, gitUrl: "https://github.com/acme/checkout.git" };

  test("a snapshot names the projects' revision only when it keeps every row whole", async () => {
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    // The fixture's remote carries a credential the capture strips: not whole.
    recordListRevision(scope, "project", knowledge, scope.store(projectStore).getState().projects);
    expect(captureNodeSnapshot(scope).listRevisions).toBeUndefined();

    scope.store(projectStore).getState().setProjects([clean]);
    // Rows written since the read: no revision describes them.
    expect(captureNodeSnapshot(scope).listRevisions).toBeUndefined();
    recordListRevision(scope, "project", knowledge, scope.store(projectStore).getState().projects);
    const snapshot = captureNodeSnapshot(scope, 7_000);
    expect(snapshot.listRevisions).toEqual({
      generation: knowledge.generation,
      project: knowledge.revision,
    });
    await store.write(snapshot);
    expect((await readNodeSnapshot(LEAF))?.listRevisions).toEqual(snapshot.listRevisions);
  });

  test("hydration seeds the revision, so the first read can be answered unchanged", () => {
    const { scope: source } = openLeaf();
    loadAuthoritative(source);
    source.store(projectStore).getState().setProjects([clean]);
    recordListRevision(
      source,
      "project",
      knowledge,
      source.store(projectStore).getState().projects,
    );
    const snapshot = captureNodeSnapshot(source, 7_000);

    const { scope } = openLeaf();
    expect(hydrateScopeFromSnapshot(scope, snapshot)).toBe(true);
    expect(
      listRevisionFor(scope, "project", scope.store(projectStore).getState().projects),
    ).toEqual(knowledge);
  });

  test("a snapshot from an older build names nothing, so the first read is in full", () => {
    const { listRevisions: _none, ...older } = savedSnapshot();
    const { scope } = openLeaf();
    expect(hydrateScopeFromSnapshot(scope, older)).toBe(true);
    expect(
      listRevisionFor(scope, "project", scope.store(projectStore).getState().projects),
    ).toBeNull();
  });
});

describe("the writer", () => {
  const FIRST = 7;
  const EVERY = 11;

  function controlled() {
    const first = installControlledTimeout(FIRST, { label: "snapshot first write" });
    const every = installControlledTimeout(EVERY, { label: "snapshot interval" });
    timers.push(first, every);
    return { first, every };
  }

  test("writes only once the scope holds authoritative lists, then only when they change", async () => {
    const { first, every } = controlled();
    const { scope } = openLeaf();
    const stop = startNodeSnapshotWriter(scope, store, { firstWriteMs: FIRST, intervalMs: EVERY });
    first.advance();
    await flush();
    expect(backend.bodies.size).toBe(0);

    loadAuthoritative(scope);
    every.advance();
    await flush();
    expect(JSON.parse(backend.bodies.get(LEAF)!).projects[0].name).toBe("Checkout");

    const before = backend.bodies.get(LEAF);
    every.advance();
    await flush();
    expect(backend.bodies.get(LEAF)).toBe(before);

    // A clear makes the next tick write it again.
    await clearNodeSnapshot(LEAF);
    expect(backend.bodies.size).toBe(0);
    every.advance();
    await flush();
    expect(backend.bodies.has(LEAF)).toBe(true);

    stop();
    expect(every.pendingCount()).toBe(0);
  });

  test("a tick captures nothing until a captured store changes (1004, R-12)", async () => {
    const { first, every } = controlled();
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    let captures = 0;
    const stop = startNodeSnapshotWriter(scope, store, {
      firstWriteMs: FIRST,
      intervalMs: EVERY,
      now: () => {
        captures += 1;
        return 0;
      },
    });
    first.advance();
    await flush();
    expect(captures).toBe(1);
    expect(backend.bodies.has(LEAF)).toBe(true);

    every.advance();
    await flush();
    every.advance();
    await flush();
    expect(captures).toBe(1);

    const projects = scope.store(projectStore);
    const [project] = projects.getState().projects;
    projects.setState({ projects: [{ ...project!, name: "Checkout (renamed)" }] });
    every.advance();
    await flush();
    expect(captures).toBe(2);
    expect(JSON.parse(backend.bodies.get(LEAF)!).projects[0].name).toBe("Checkout (renamed)");

    // A clear writes the unchanged record again.
    await clearNodeSnapshot(LEAF);
    every.advance();
    await flush();
    expect(captures).toBe(3);
    expect(backend.bodies.has(LEAF)).toBe(true);
    stop();
  });

  test("keeps changes made while the previous snapshot is being written", async () => {
    const { first, every } = controlled();
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    const gate = Promise.withResolvers<void>();
    const writes: NodeSnapshot[] = [];
    const stop = startNodeSnapshotWriter(
      scope,
      {
        ...store,
        async write(snapshot) {
          writes.push(snapshot);
          if (writes.length === 1) await gate.promise;
          return store.write(snapshot);
        },
      },
      { firstWriteMs: FIRST, intervalMs: EVERY },
    );
    try {
      first.advance();
      expect(writes).toHaveLength(1);
      scope
        .store(projectStore)
        .getState()
        .setProjects([{ ...project, name: "New name" }]);
      every.advance();
      expect(writes).toHaveLength(1);
      gate.resolve();
      await flush();
      every.advance();
      await flush();
      expect(writes.map((snapshot) => snapshot.projects[0]?.name)).toEqual([
        "Checkout",
        "New name",
      ]);
      expect((await store.read(LEAF))?.projects[0]?.name).toBe("New name");
    } finally {
      gate.resolve();
      stop();
    }
  });

  test("retries a failed snapshot write without requiring another store change", async () => {
    const { first, every } = controlled();
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    let writes = 0;
    const stop = startNodeSnapshotWriter(
      scope,
      {
        ...store,
        async write(snapshot) {
          writes += 1;
          if (writes === 1) throw new Error("Snapshot storage unavailable");
          return store.write(snapshot);
        },
      },
      { firstWriteMs: FIRST, intervalMs: EVERY },
    );
    try {
      first.advance();
      await flush();
      expect(await store.read(LEAF)).toBeNull();
      every.advance();
      await flush();
      expect((await store.read(LEAF))?.projects[0]?.name).toBe("Checkout");
      every.advance();
      await flush();
      expect(writes).toBe(2);
    } finally {
      stop();
    }
  });

  test("a hydrated scope writes nothing while resyncing, and writes as soon as it is live", async () => {
    const { first } = controlled();
    const snapshot = savedSnapshot();
    const { scope } = openLeaf();
    hydrateScopeFromSnapshot(scope, snapshot);
    const stop = startNodeSnapshotWriter(scope, store, { firstWriteMs: FIRST, intervalMs: EVERY });
    first.advance();
    await flush();
    expect(backend.bodies.size).toBe(0);
    loadAuthoritative(scope);
    await flush();
    expect(scopeSnapshotSync(scope).get().state).toBe("live");
    expect(backend.bodies.has(LEAF)).toBe(true);
    stop();
  });

  test("stopping writes once more and clears its timers", async () => {
    const { first } = controlled();
    const { scope } = openLeaf();
    loadAuthoritative(scope);
    const stop = startNodeSnapshotWriter(scope, store, { firstWriteMs: FIRST, intervalMs: EVERY });
    stop();
    await flush();
    expect(backend.bodies.has(LEAF)).toBe(true);
    expect(first.pendingCount()).toBe(0);
  });
});

describe("clearing", () => {
  test("sign-out (a whole-window protected clear) drops every node's snapshot", async () => {
    await store.write(savedSnapshot());
    await store.write(savedSnapshot("bk_other" as BackendId));
    clearProtectedRichContent("logout");
    await flush();
    expect(await store.entries()).toEqual([]);
  });

  test("a node's credential or identity change drops only that node's", async () => {
    await store.write(savedSnapshot());
    await store.write(savedSnapshot("bk_other" as BackendId));
    clearProtectedRichContent("credentials", { nodeId: "bk_other" });
    await flush();
    expect((await store.entries()).map((entry) => entry.nodeId)).toEqual([LEAF]);
  });

  test("clearAll records the request first and removes the record once done", async () => {
    await store.write(savedSnapshot());
    const pending = clearAllNodeSnapshots();
    expect(localStorage.getItem("orkestrator-node-snapshots-clear-pending")).toBe("1");
    await pending;
    expect(localStorage.getItem("orkestrator-node-snapshots-clear-pending")).toBeNull();
    expect(await store.entries()).toEqual([]);
  });

  test("a node removed from the registry loses its snapshot; an unloaded registry prunes nothing", async () => {
    await store.write(savedSnapshot());
    await store.write(savedSnapshot("bk_other" as BackendId));
    let state = {
      loaded: false,
      unsupported: false,
      selfId: null,
      nodes: [],
    } as unknown as PortalState;
    const listeners = new Set<(next: PortalState) => void>();
    const source = {
      getState: () => state,
      subscribe(listener: (next: PortalState) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
    const stop = startSnapshotRegistryWatch(store, source);
    await flush();
    expect(await store.entries()).toHaveLength(2);

    state = { ...state, loaded: true, nodes: [{ nodeId: LEAF }] } as unknown as PortalState;
    for (const listener of listeners) listener(state);
    await flush();
    expect((await store.entries()).map((entry) => entry.nodeId)).toEqual([LEAF]);
    stop();
    expect(listeners.size).toBe(0);
  });
});

test("a snapshot read that does not answer gives up within its budget", async () => {
  const timer = installControlledTimeout(25, { label: "snapshot read budget" });
  timers.push(timer);
  const stuck = {
    ...store,
    read: () => new Promise<NodeSnapshot | null>(() => undefined),
  } as NodeSnapshotStore;
  const read = readNodeSnapshot(LEAF, 25, stuck);
  expect(timer.advance()).toBe(1);
  expect(await read).toBeNull();
});

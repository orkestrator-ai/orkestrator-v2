import { registrarFrom } from "./commands/registry-contracts.js";
import { registerAgentMailCommands } from "./commands/registry-mail.js";
import type { CommandContext, CommandHandler } from "./commands/context.js";
import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  COORDINATOR_EXECUTION_POLICY,
  COORDINATOR_WORKSPACE_VERSION,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import { describeAgentRegistrySummary } from "@orkestrator/protocol/agent-registry";
import { goalStatusSummary } from "@orkestrator/protocol/native-agent-goal";
import { PANE_LAYOUT_VERSION } from "@orkestrator/protocol/pane-layout";
import { encodePublicSessionId } from "@orkestrator/protocol/public-api-resources";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import {
  seedStore,
  seedUnreadableStore,
  storageDatabase,
  storageInternals,
} from "./storage/test-support.js";
import { AgentRegistry, type AgentRegistrySources } from "./agent-registry.js";
import { StorageService } from "./storage/service.js";

async function fixture(extraNativeTabs = 0) {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-agent-registry-"));
  const storage = new StorageService(dataDir);
  await storage.init();
  await storage.addProject({
    id: "p1",
    name: "p1",
    gitUrl: "https://example.invalid/p1.git",
    localPath: null,
    addedAt: new Date(0).toISOString(),
    order: 0,
  });
  for (const [id, status] of [
    ["running-env", "running"],
    ["stopped-env", "stopped"],
  ] as const) {
    await storage.addEnvironment({
      id,
      projectId: "p1",
      name: id,
      branch: "main",
      containerId: null,
      status,
      prUrl: null,
      prState: null,
      hasMergeConflicts: null,
      createdAt: new Date(0).toISOString(),
      networkAccessMode: "restricted",
      order: 0,
      environmentType: "local",
    });
    await storage.savePaneLayout(
      id,
      {
        version: PANE_LAYOUT_VERSION,
        containerId: null,
        activePaneId: "pane",
        root: {
          kind: "leaf",
          id: "pane",
          tabs: [
            { id: "native", type: "agent-native", nativeAgentData: { platform: "claude" } },
            ...Array.from({ length: extraNativeTabs }, (_, index) => ({
              id: `native-${index}`,
              type: "agent-native",
              nativeAgentData: { platform: "codex" },
            })),
            { id: "tmux", type: "claude-tmux" },
            { id: "terminal", type: "codex" },
            { id: "shell", type: "plain" },
            { id: "review", type: "multi-review" },
          ],
          activeTabId: "native",
        },
      },
      0,
    );
  }
  const now = new Date(0).toISOString();
  await storage.coordinators.mutateCoordinatorWorkspace("p1", () => ({
    version: COORDINATOR_WORKSPACE_VERSION,
    id: "coordinator-1",
    projectId: "p1",
    executionPolicy: COORDINATOR_EXECUTION_POLICY,
    lifecycleState: "ready",
    conversations: [
      {
        id: "main",
        tabId: "coordinator-main",
        logicalSessionKey: "coordinator-coordinator-1:main",
        agent: "codex",
        title: "Coordinator",
        createdAt: now,
        mailboxIncarnationId: "incarnation-main",
        role: "main",
      },
    ],
    selectedConversationId: "main",
    repositoryContextRevision: 0,
    createdAt: now,
    updatedAt: now,
  }));
  return { storage, dataDir };
}

async function expectScopedSnapshot(
  registry: AgentRegistry,
  environmentId: string,
  projectId?: string,
) {
  const full = await registry.snapshot();
  const entries = full.entries.filter(
    (entry) =>
      entry.environmentId === environmentId && (!projectId || entry.projectId === projectId),
  );
  expect(await registry.snapshot({ environmentId, projectId })).toEqual({
    generatedAt: expect.any(String),
    entries,
    environments: entries.length
      ? full.environments.filter((summary) => summary.environmentId === environmentId)
      : [],
  });
}

/**
 * Makes one committed row unparsable, bumping the store's revision so no
 * cached copy is served, and returns a function that puts the row back.
 */
function corruptRow(storage: StorageService, store: string, key: string): () => void {
  const { db } = storageDatabase(storage);
  const bump = () =>
    db.query("UPDATE stores SET revision = revision + 1 WHERE name = ?").run(store);
  const row = db
    .query("SELECT value FROM store_rows WHERE store = ? AND key = ?")
    .get(store, key) as { value: string } | null;
  if (!row) throw new Error(`No ${store} row ${key}`);
  db.query("UPDATE store_rows SET value = '{ torn' WHERE store = ? AND key = ?").run(store, key);
  bump();
  return () => {
    db.query("UPDATE store_rows SET value = ? WHERE store = ? AND key = ?").run(
      row.value,
      store,
      key,
    );
    bump();
  };
}

describe("Scoped registry snapshots", () => {
  test.each([1, 20, 200])("decodes one environment and layout among %i", async (count) => {
    const { storage, dataDir } = await fixture(5);
    try {
      const template = await storage.getEnvironment("running-env");
      const layout = await storage.getPaneLayout("running-env");
      const environments = Array.from({ length: count }, (_, i) => ({
        ...template!,
        id: `sample-${i}`,
        name: `registry-env-${i}`,
      }));
      seedStore(dataDir, "environments.json", environments);
      seedStore(
        dataDir,
        "pane-layouts.json",
        Object.fromEntries(environments.map(({ id }) => [id, { ...layout!, environmentId: id }])),
      );
      const registry = new AgentRegistry(storage);
      const environmentId = environments[count - 1]!.id;
      const full = await registry.snapshot();
      expect(full.entries).toHaveLength(count * 8 + 1);
      const list = spyOn(storage.coordinators, "listCoordinatorWorkspaces");
      const listing = spyOn(storage, "readAgentRegistryMembers");
      const parse = spyOn(JSON, "parse");
      try {
        const scoped = await registry.snapshot({ environmentId });
        const rows = parse.mock.calls.map(([value]) => value);
        expect(rows.filter((value) => value.includes('"name":"registry-env-'))).toHaveLength(1);
        expect(rows.filter((value) => value.includes('"environmentId":"sample-'))).toHaveLength(1);
        expect(list).not.toHaveBeenCalled();
        expect(listing).not.toHaveBeenCalled();
        expect(scoped.entries).toEqual(
          full.entries.filter((entry) => entry.environmentId === environmentId),
        );
        expect(scoped.environments).toEqual(
          full.environments.filter((item) => item.environmentId === environmentId),
        );
      } finally {
        parse.mockRestore();
        listing.mockRestore();
        list.mockRestore();
      }
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("matches full membership across filters, deletion, orphaned records and unreadable layouts", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const registry = new AgentRegistry(storage);
      await expectScopedSnapshot(registry, "stopped-env", "p1");
      await expectScopedSnapshot(registry, "running-env", "other");
      await expectScopedSnapshot(registry, "missing");
      const environment = await storage.getEnvironment("running-env");
      seedStore(dataDir, "environments.json", [
        { ...environment, deletionRequestedAt: new Date(0).toISOString() },
      ]);
      await expectScopedSnapshot(registry, "running-env");
      await expectScopedSnapshot(registry, "stopped-env");
      seedStore(dataDir, "environments.json", [{ ...environment, projectId: "gone" }]);
      await expectScopedSnapshot(registry, "running-env");
      seedStore(dataDir, "environments.json", [environment]);
      seedUnreadableStore(dataDir, "pane-layouts.json");
      await expectScopedSnapshot(registry, "running-env");
      expect(await storage.loadPaneLayoutsForReconciliation()).toEqual({
        available: false,
        layouts: {},
      });
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("an environment stored under a coordinator runtime ID is listed beside the conversation", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const template = await storage.getEnvironment("running-env");
      const { version, containerId, activePaneId, root } =
        (await storage.getPaneLayout("running-env"))!;
      const shared = coordinatorRuntimeId("coordinator-1", "main");
      for (const id of [shared, coordinatorRuntimeId("unknown")]) {
        await storage.addEnvironment({ ...template!, id, name: id });
        await storage.savePaneLayout(id, { version, containerId, activePaneId, root }, 0);
      }
      const registry = new AgentRegistry(storage);
      const scoped = await registry.snapshot({ environmentId: shared });
      expect(scoped.entries.map((entry) => entry.ownerKind).toSorted()).toEqual([
        "coordinator",
        "environment",
        "environment",
        "environment",
      ]);
      await expectScopedSnapshot(registry, shared);
      await expectScopedSnapshot(registry, shared, "p1");
      await expectScopedSnapshot(registry, shared, "other");
      await expectScopedSnapshot(registry, coordinatorRuntimeId("unknown"));
      expect(
        (await registry.snapshot({ environmentId: coordinatorRuntimeId("unknown") })).entries,
      ).toHaveLength(3);
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("full and scoped snapshots omit only members affected by an unreadable row", async () => {
    const { storage, dataDir } = await fixture();
    try {
      await storage.addProject({
        id: "p2",
        name: "p2",
        gitUrl: "https://example.invalid/p2.git",
        localPath: null,
        addedAt: new Date(0).toISOString(),
        order: 1,
      });
      const registry = new AgentRegistry(storage);
      const healthy = (await registry.snapshot({ environmentId: "running-env" })).entries;
      expect(healthy).toHaveLength(3);
      const environmentEntries = async () =>
        (await registry.snapshot()).entries.filter((entry) => entry.ownerKind === "environment");
      expect(await environmentEntries()).toHaveLength(6);

      // A damaged unrelated project has no members. The other two rows own only stopped-env.
      for (const [store, key] of [
        ["environments", "stopped-env"],
        ["projects", "p2"],
        ["pane-layouts", "stopped-env"],
      ] as const) {
        const restore = corruptRow(storage, store, key);
        try {
          expect(await environmentEntries()).toHaveLength(store === "projects" ? 6 : 3);
          await expectScopedSnapshot(registry, "running-env");
          await expectScopedSnapshot(registry, "stopped-env");
          if (store === "pane-layouts") {
            expect(await storage.loadPaneLayoutsForReconciliation()).toEqual({
              available: false,
              layouts: {},
            });
          }
          expect((await registry.snapshot({ environmentId: "running-env" })).entries).toEqual(
            healthy,
          );
        } finally {
          restore();
        }
      }

      // The target's own unreadable row reads as absent in both.
      for (const [store, key] of [
        ["environments", "running-env"],
        ["projects", "p1"],
        ["pane-layouts", "running-env"],
      ] as const) {
        const restore = corruptRow(storage, store, key);
        try {
          expect(await environmentEntries()).toHaveLength(store === "projects" ? 0 : 3);
          await expectScopedSnapshot(registry, "stopped-env");
          await expectScopedSnapshot(registry, "running-env");
          expect((await registry.snapshot({ environmentId: "running-env" })).entries).toEqual([]);
        } finally {
          restore();
        }
      }
      expect((await registry.snapshot({ environmentId: "running-env" })).entries).toEqual(healthy);
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("full and scoped snapshots agree on whole-document stores and buffered writes", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const registry = new AgentRegistry(storage);
      const running = (await storage.getEnvironment("running-env"))!;
      const stopped = (await storage.getEnvironment("stopped-env"))!;
      const layout = (await storage.getPaneLayout("running-env"))!;
      const { version, containerId, activePaneId } = layout;
      const environmentEntries = async () =>
        (await registry.snapshot()).entries.filter((entry) => entry.ownerKind === "environment");
      expect(await environmentEntries()).toHaveLength(6);

      // Legacy whole documents: an environments array whose duplicate ID is
      // resolved first-wins, and pane layouts held as one record.
      seedUnreadableStore(
        dataDir,
        "environments.json",
        JSON.stringify([
          running,
          { ...running, projectId: "gone" },
          { ...stopped, deletionRequestedAt: new Date(0).toISOString() },
          { ...stopped, deletionRequestedAt: undefined },
        ]),
      );
      seedUnreadableStore(
        dataDir,
        "pane-layouts.json",
        JSON.stringify({ "running-env": layout, "stopped-env": layout }),
      );
      expect(storageDatabase(storage).readStoreSerialized("environments")?.mode).toBe("document");
      expect(storageDatabase(storage).readStoreSerialized("pane-layouts")?.mode).toBe("document");
      expect((await environmentEntries()).map((entry) => entry.environmentId)).toEqual([
        "running-env",
        "running-env",
        "running-env",
      ]);
      await expectScopedSnapshot(registry, "running-env");
      await expectScopedSnapshot(registry, "stopped-env");
      await expectScopedSnapshot(registry, "running-env", "p1");

      // Row stores again, then a layout change buffered in an atomic scope:
      // both reads see the uncommitted layout, and only inside the scope.
      seedStore(dataDir, "environments.json", [running, stopped]);
      seedStore(dataDir, "pane-layouts.json", { "running-env": layout, "stopped-env": layout });
      expect(await environmentEntries()).toHaveLength(6);
      const single = {
        version,
        containerId,
        activePaneId,
        root: {
          kind: "leaf",
          id: "pane",
          tabs: [{ id: "native", type: "agent-native", nativeAgentData: { platform: "claude" } }],
          activeTabId: "native",
        },
      };
      await storageInternals(storage).context.atomically(async () => {
        await storage.savePaneLayout("stopped-env", single, layout.revision ?? 0);
        expect(
          storageInternals(storage).context.loadStoreSerialized(
            storageInternals(storage).repos.files.paneLayoutsFile(),
          ),
        ).toBeUndefined();
        const entries = await environmentEntries();
        expect(entries.filter((entry) => entry.environmentId === "stopped-env")).toHaveLength(1);
        expect(entries).toHaveLength(4);
        await expectScopedSnapshot(registry, "stopped-env");
        await expectScopedSnapshot(registry, "running-env");
      });
      expect(await environmentEntries()).toHaveLength(4);
      await expectScopedSnapshot(registry, "stopped-env");
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("returning and reloading read live activity and prompts without an event", async () => {
    const { storage, dataDir } = await fixture();
    try {
      let request: string | undefined;
      const sources: AgentRegistrySources = {
        native: () => (request ? "waiting" : "working"),
        pending: async () =>
          request
            ? { interactionId: request, kind: "question", label: "Question", since: 1, count: 1 }
            : undefined,
      };
      const registry = new AgentRegistry(storage, sources);
      const read = async (reader: AgentRegistry) =>
        (await reader.snapshot({ environmentId: "running-env" }, { includePending: true }))
          .entries[0];
      expect((await read(registry))?.state).toBe("working");
      await registry.snapshot({ environmentId: "stopped-env" });
      request = "first";
      expect(await read(registry)).toMatchObject({
        state: "waiting",
        pending: { interactionId: "first" },
      });
      request = "second";
      expect(await read(new AgentRegistry(storage, sources))).toMatchObject({
        state: "waiting",
        pending: { interactionId: "second" },
      });
      request = undefined;
      const resumed = await read(registry);
      expect(resumed?.state).toBe("working");
      expect(resumed?.pending).toBeUndefined();
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("AgentRegistry", () => {
  test("a tab between a goal's iterations reads idle, with the goal saying it will continue", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const summary = goalStatusSummary({
        goalId: "g1",
        status: "active",
        iterations: 4,
        maxIterations: 20,
        updatedAt: new Date(0).toISOString(),
      });
      const asked: string[] = [];
      const registry = new AgentRegistry(storage, {
        native: () => "idle",
        goal: async (environmentId, _agent, logicalSessionKey) => {
          asked.push(logicalSessionKey);
          return environmentId === "running-env" ? summary : undefined;
        },
      });
      const { entries } = await registry.snapshot({ projectId: "p1" });
      const running = entries.find(
        (entry) => entry.environmentId === "running-env" && entry.tabId === "native",
      );
      expect(running).toMatchObject({
        state: "idle",
        goal: { status: "active", running: true, iterations: 4, maxIterations: 20 },
      });
      // Only native tabs can hold a goal; a coordinator conversation never does.
      expect(asked.toSorted()).toEqual(["env-running-env:native", "env-stopped-env:native"]);
      expect(entries.filter((entry) => entry.goal)).toHaveLength(1);
      await expectScopedSnapshot(registry, "running-env", "p1");
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("a coordinator conversation that failed to start reads stopped, and only that one", async () => {
    const { storage, dataDir } = await fixture();
    try {
      await storage.coordinators.mutateCoordinatorWorkspace("p1", (current) => ({
        ...current!,
        conversations: [
          ...current!.conversations,
          {
            ...current!.conversations[0]!,
            id: "side",
            tabId: "coordinator-side",
            logicalSessionKey: "coordinator-coordinator-1:side",
            role: "side",
            sideOrdinal: 1,
            startupError: "bridge failed",
          },
        ],
      }));
      const registry = new AgentRegistry(storage, {
        native: () => "idle",
        tmux: () => undefined,
      });
      await expectScopedSnapshot(registry, coordinatorRuntimeId("coordinator-1", "main"));
      await expectScopedSnapshot(registry, coordinatorRuntimeId("coordinator-1", "side"), "p1");
      await expectScopedSnapshot(registry, coordinatorRuntimeId("coordinator-1", "side"), "other");
      await expectScopedSnapshot(registry, coordinatorRuntimeId("coordinator-1"));
      const states = Object.fromEntries(
        (await registry.snapshot({ projectId: "p1" })).entries
          .filter((entry) => entry.ownerKind === "coordinator")
          .map((entry) => [entry.tabId, entry.state]),
      );
      expect(states).toEqual({ "coordinator-main": "idle", "coordinator-side": "stopped" });
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("lists every agent tab and coordinator with live state and counts", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const registry = new AgentRegistry(storage, {
        native: (environmentId) =>
          environmentId === "running-env"
            ? "working"
            : environmentId.startsWith("coordinator:")
              ? "idle"
              : "unknown",
        tmux: () => "waiting",
      });
      const commands = new Map<string, CommandHandler>();
      registerAgentMailCommands(
        registrarFrom((name, handler) => {
          commands.set(name, handler);
        }),
      );
      const context = { agentRegistry: registry } as CommandContext;
      const command = commands.get("get_agent_registry")!;
      // Two snapshots taken in turn can straddle a millisecond, so their clock
      // stamps may differ; everything else must match.
      const anyStamp = { generatedAt: expect.any(String) };
      const viaCommand = await command({ projectId: "p1", environmentId: "stopped-env" }, context);
      expect(viaCommand).toEqual({
        ...(await registry.snapshot({ projectId: "p1", environmentId: "stopped-env" })),
        ...anyStamp,
      });
      const unfiltered = await command({ projectId: 1, environmentId: null }, context);
      expect(unfiltered).toEqual({ ...(await registry.snapshot({})), ...anyStamp });
      await expect(command({}, {} as CommandContext)).rejects.toThrow(
        "Agent registry is unavailable",
      );
      const snapshot = await registry.snapshot({ projectId: "p1" });
      const states = Object.fromEntries(
        snapshot.entries.map((entry) => [`${entry.environmentId}/${entry.tabId}`, entry.state]),
      );
      expect(states).toEqual({
        "running-env/native": "working",
        "running-env/tmux": "waiting",
        // A terminal CLI reports no per-tab activity.
        "running-env/terminal": "unknown",
        "stopped-env/native": "stopped",
        "stopped-env/tmux": "stopped",
        "stopped-env/terminal": "stopped",
        [`${coordinatorRuntimeId("coordinator-1", "main")}/coordinator-main`]: "idle",
      });
      const running = snapshot.environments.find((item) => item.environmentId === "running-env")!;
      expect(running).toMatchObject({ tabs: 3, working: 1, waiting: 1, unknown: 1 });
      expect(describeAgentRegistrySummary(running)).toBe("3 agent tabs · 1 working · 1 waiting");
      expect(snapshot.entries.find((entry) => entry.ownerKind === "coordinator")).toMatchObject({
        coordinatorRole: "main",
        agent: "codex",
        sessionId: encodePublicSessionId(
          coordinatorRuntimeId("coordinator-1", "main"),
          "coordinator-main",
        ),
      });

      const one = await registry.snapshot({ environmentId: "stopped-env" });
      expect(one.environments).toEqual([
        expect.objectContaining({ environmentId: "stopped-env", tabs: 3, stopped: 3 }),
      ]);
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("names what a waiting native tab waits on only when asked, and only for that tab", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const asked: string[] = [];
      const pending = {
        interactionId: "approval-1",
        kind: "command-approval" as const,
        label: "Needs approval",
        detail: "Run bun install",
        since: 1_000,
        count: 1,
      };
      const registry = new AgentRegistry(storage, {
        native: (environmentId) => (environmentId === "running-env" ? "waiting" : "idle"),
        tmux: () => "waiting",
        pending: async (environmentId, _agent, logicalSessionKey) => {
          asked.push(`${environmentId}/${logicalSessionKey}`);
          return pending;
        },
      });
      // A plain snapshot never reaches a provider.
      const plain = await registry.snapshot({ projectId: "p1" });
      expect(asked).toEqual([]);
      expect(plain.entries.some((entry) => entry.pending)).toBe(false);

      const withPending = await registry.snapshot({ projectId: "p1" }, { includePending: true });
      // Only the waiting native tab is read: not tmux, not a stopped environment.
      expect(asked).toEqual(["running-env/env-running-env:native"]);
      expect(
        withPending.entries
          .filter((entry) => entry.pending)
          .map((entry) => [entry.environmentId, entry.tabId, entry.pending]),
      ).toEqual([["running-env", "native", pending]]);

      // The command passes the flag through, and only a literal `true` counts.
      const commands = new Map<string, CommandHandler>();
      registerAgentMailCommands(
        registrarFrom((name, handler) => {
          commands.set(name, handler);
        }),
      );
      const command = commands.get("get_agent_registry")!;
      const context = { agentRegistry: registry } as CommandContext;
      asked.length = 0;
      await command({ environmentId: "running-env", includePending: "yes" }, context);
      expect(asked).toEqual([]);
      const viaCommand = (await command(
        { environmentId: "running-env", includePending: true },
        context,
      )) as Awaited<ReturnType<AgentRegistry["snapshot"]>>;
      expect(viaCommand.entries.find((entry) => entry.tabId === "native")?.pending).toEqual(
        pending,
      );
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("one deadline bounds stalled tabs without dropping faster siblings", async () => {
    const { storage, dataDir } = await fixture(2);
    const clock = new ManualClock();
    const slow = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<void>();
    try {
      const registry = new AgentRegistry(
        storage,
        {
          native: () => "waiting",
          pending: async (_environmentId, _agent, key) => {
            if (key.endsWith(":native-1")) started.resolve();
            if (key.endsWith(":native") || key.endsWith(":native-1")) return slow.promise;
            return {
              interactionId: "request",
              kind: "question",
              label: "Question",
              since: 1,
              count: 1,
            };
          },
        },
        clock,
      );
      let returned = false;
      const reading = registry
        .snapshot({ environmentId: "running-env" }, { includePending: true })
        .then((result) => {
          returned = true;
          return result;
        });
      await started.promise;
      await clock.advanceAsync(1_999);
      expect(returned).toBe(false);
      await clock.advanceAsync(1);
      const result = await reading;
      expect(result.entries.filter((entry) => entry.pending).map((entry) => entry.tabId)).toEqual([
        "native-0",
      ]);
      expect(clock.pendingCount()).toBe(0);
    } finally {
      slow.resolve(undefined);
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });

  test("a pending read that fails leaves the tab without a summary", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const registry = new AgentRegistry(storage, {
        native: () => "waiting",
        pending: async () => {
          throw new Error("bridge unreachable");
        },
      });
      const snapshot = await registry.snapshot(
        { environmentId: "running-env" },
        { includePending: true },
      );
      expect(snapshot.entries.find((entry) => entry.tabId === "native")).toMatchObject({
        state: "waiting",
      });
      expect(snapshot.entries.some((entry) => entry.pending)).toBe(false);
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

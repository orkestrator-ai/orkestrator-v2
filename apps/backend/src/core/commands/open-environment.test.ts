import { describe, expect, mock, test } from "bun:test";
import * as Schema from "effect/Schema";
import { OpenEnvironmentResultSchema } from "@orkestrator/protocol/contract/domains/native-sessions";
import type { TerminalStateSnapshot } from "@orkestrator/protocol/terminal-history";
import type { CommandContext } from "./context.js";
import { focusedTabOf, openEnvironment } from "./open-environment.js";
import type { RegistryDependencies } from "./registry-types.js";
import type { PersistedPaneLayout } from "../models.js";

const ENV = "env-1";

function layout(activePaneId: string, root: unknown): PersistedPaneLayout {
  return {
    version: 1,
    environmentId: ENV,
    containerId: null,
    activePaneId,
    root,
    updatedAt: "2026-12-09T00:00:00.000Z",
    revision: 3,
  } as PersistedPaneLayout;
}

const leaf = (id: string, activeTabId: string | null, tabs: Array<[string, string]>) => ({
  kind: "leaf",
  id,
  activeTabId,
  tabs: tabs.map(([tabId, type]) => ({ id: tabId, type })),
});

const split = (...children: unknown[]) => ({
  kind: "split",
  id: "root",
  direction: "horizontal",
  sizes: children.map(() => 100 / children.length),
  children,
});

const SAVED = layout(
  "terminals",
  split(
    leaf("terminals", "t1", [
      ["t1", "plain"],
      ["t2", "plain"],
    ]),
    leaf("agents", "a1", [["a1", "agent-native"]]),
  ),
);

const SNAPSHOT: TerminalStateSnapshot = {
  formatVersion: 1,
  mode: "state",
  output: "$ ls\r\n",
  pendingOutput: "",
  generation: 2,
  revision: 41,
  historyId: "h1",
  incarnation: "i1",
  cols: 80,
  rows: 24,
  earliestSequence: 0,
  latestSequence: 5,
  historyTruncated: false,
  historyGap: false,
  completed: false,
};

function context(options: {
  layout?: PersistedPaneLayout | null;
  environmentType?: "local" | "docker";
  sessions?: Record<string, string>;
  snapshot?: TerminalStateSnapshot | null | Error;
  revisionAfterRead?: string;
}) {
  const sessions = options.sessions ?? {};
  const stateSnapshot = mock(async (_sessionId: string) => {
    if (options.snapshot instanceof Error) throw options.snapshot;
    return options.snapshot === undefined ? SNAPSHOT : options.snapshot;
  });
  const getPaneLayout = mock(async () => (options.layout === undefined ? SAVED : options.layout));
  const created = mock(() => undefined);
  const value = {
    storage: {
      getPaneLayout,
      getResourceSnapshotRevision: async () => options.revisionAfterRead ?? "r1",
      getEnvironment: async (id: string) =>
        id === ENV ? { id, environmentType: options.environmentType ?? "local" } : null,
    },
    runtime: {
      terminals: {
        sessionIdForStableKey: (key: string) => sessions[key],
        sessionConfig: (id: string) =>
          Object.values(sessions).includes(id) ? { kind: "local" } : undefined,
        hasProcess: () => false,
        // A read never takes these paths.
        existingStableSession: created,
        rememberStableSession: created,
        history: { stateSnapshot },
      },
    },
  } as unknown as CommandContext;
  return { context: value, stateSnapshot, getPaneLayout, created };
}

const unconditional: RegistryDependencies["conditionalManifestSnapshot"] = async (
  _args,
  _storage,
  _resource,
  load,
) => await load();

const localKey = (tabId: string) => `local\0${ENV}\0${tabId}`;

describe("focusedTabOf", () => {
  test("the active pane's active tab", () => {
    expect(focusedTabOf(SAVED)).toEqual({ id: "t1", type: "plain" });
  });

  test("falls back to the first pane, in layout order, whose active tab exists", () => {
    const saved = layout(
      "gone",
      split(
        leaf("empty", "missing", [["x", "plain"]]),
        leaf("agents", "a1", [["a1", "agent-native"]]),
      ),
    );
    expect(focusedTabOf(saved)).toEqual({ id: "a1", type: "agent-native" });
  });

  test("no layout, or no valid active tab, has no focus", () => {
    expect(focusedTabOf(null)).toBeNull();
    expect(focusedTabOf(layout("p", leaf("p", null, [["x", "plain"]])))).toBeNull();
    expect(focusedTabOf(layout("p", { kind: "leaf" }))).toBeNull();
  });
});

describe("openEnvironment", () => {
  test("returns the layout, the focused tab and its terminal's state snapshot", async () => {
    const {
      context: ctx,
      stateSnapshot,
      created,
    } = context({
      sessions: { [localKey("t1")]: "env-1:s1" },
    });
    const result = await openEnvironment({ environmentId: ENV }, ctx, unconditional);
    expect(result).toEqual({
      layout: SAVED,
      focusedTabId: "t1",
      focused: { kind: "terminal", terminal: { sessionId: "env-1:s1", snapshot: SNAPSHOT } },
    });
    expect(stateSnapshot).toHaveBeenCalledWith("env-1:s1");
    expect(created).not.toHaveBeenCalled();
    // The answer is what the contract declares.
    expect(Schema.decodeUnknownSync(OpenEnvironmentResultSchema)(result)).toEqual(result);
  });

  test("a container environment looks the session up under its container key", async () => {
    const { context: ctx } = context({
      environmentType: "docker",
      sessions: { [`container\0${ENV}\0t1`]: "c1:s1" },
    });
    const result = await openEnvironment({ environmentId: ENV }, ctx, unconditional);
    expect(result.focused).toEqual({
      kind: "terminal",
      terminal: { sessionId: "c1:s1", snapshot: SNAPSHOT },
    });
  });

  test("a terminal with no session yet, or no snapshot, has no seed", async () => {
    for (const options of [
      {},
      { sessions: { [localKey("t1")]: "env-1:s1" }, snapshot: null },
      { sessions: { [localKey("t1")]: "env-1:s1" }, snapshot: new Error("oversized") },
    ]) {
      const { context: ctx } = context(options);
      const result = await openEnvironment({ environmentId: ENV }, ctx, unconditional);
      expect(result.focusedTabId).toBe("t1");
      expect(result.focused).toEqual({ kind: "none" });
    }
  });

  test("an agent without a platform, a file focus, and no layout, have no seed", async () => {
    const agentFocused = layout("agents", SAVED.root);
    const { context: ctx, stateSnapshot } = context({
      layout: agentFocused,
      sessions: { [localKey("t1")]: "env-1:s1" },
    });
    expect(await openEnvironment({ environmentId: ENV }, ctx, unconditional)).toEqual({
      layout: agentFocused,
      focusedTabId: "a1",
      focused: { kind: "none" },
    });
    expect(stateSnapshot).not.toHaveBeenCalled();

    const empty = context({ layout: null });
    expect(await openEnvironment({ environmentId: ENV }, empty.context, unconditional)).toEqual({
      layout: null,
      focusedTabId: null,
      focused: { kind: "none" },
    });
  });

  test("an unchanged layout answer still resolves focus from the store", async () => {
    const unchanged = { status: "unchanged", generation: "g1", revision: "r1" } as const;
    const conditional: RegistryDependencies["conditionalManifestSnapshot"] = mock(
      async () => unchanged,
    ) as unknown as RegistryDependencies["conditionalManifestSnapshot"];
    const { context: ctx, getPaneLayout } = context({
      sessions: { [localKey("t1")]: "env-1:s1" },
    });
    const args = { environmentId: ENV, knownManifestGeneration: "g1", knownResourceRevision: "r1" };
    const result = await openEnvironment(args, ctx, conditional);
    expect(result.layout).toEqual(unchanged);
    expect(result.focusedTabId).toBe("t1");
    expect(result.focused.kind).toBe("terminal");
    expect(getPaneLayout).toHaveBeenCalledTimes(1);
    expect(conditional).toHaveBeenCalledWith(
      args,
      ctx.storage,
      "pane-layout",
      expect.any(Function),
    );
  });

  test("an unchanged layout does not publish focus after a concurrent layout write", async () => {
    const unchanged = { status: "unchanged", generation: "g1", revision: "r1" } as const;
    const { context: ctx, stateSnapshot } = context({
      revisionAfterRead: "r2",
      layout: layout("terminals", leaf("terminals", "t2", [["t2", "plain"]])),
      sessions: { [localKey("t2")]: "env-1:s2" },
    });
    const conditional = (async () =>
      unchanged) satisfies RegistryDependencies["conditionalManifestSnapshot"];
    expect(await openEnvironment({ environmentId: ENV }, ctx, conditional)).toEqual({
      layout: unchanged,
      focusedTabId: null,
      focused: { kind: "none" },
    });
    expect(stateSnapshot).not.toHaveBeenCalled();
  });

  test("a seed-only read omits the layout body and keeps the seed", async () => {
    const { context: ctx, getPaneLayout } = context({
      sessions: { [localKey("t1")]: "env-1:s1" },
    });
    expect(
      await openEnvironment({ environmentId: ENV, omitLayout: true }, ctx, unconditional),
    ).toEqual({
      layout: null,
      focusedTabId: "t1",
      focused: { kind: "terminal", terminal: { sessionId: "env-1:s1", snapshot: SNAPSHOT } },
    });
    expect(getPaneLayout).toHaveBeenCalledTimes(1);
  });

  test("a changed layout answer is read once and focus uses that read", async () => {
    const { context: ctx, getPaneLayout } = context({});
    await openEnvironment({ environmentId: ENV }, ctx, unconditional);
    expect(getPaneLayout).toHaveBeenCalledTimes(1);
  });
});

test("the focused native tab alone receives both views, even when layout is omitted", async () => {
  const saved = layout("p", {
    ...leaf("p", "a1", []),
    tabs: ["a1", "a2"].map((id) => ({
      id,
      type: "agent-native",
      nativeAgentData: { platform: "codex", environmentId: ENV },
    })),
  });
  const { context: ctx } = context({ layout: saved });
  const views = {
    state: { status: "snapshot", token: "s" },
    transcript: { status: "snapshot", token: "t" },
  };
  const readAgentSeed = mock(async () => views);
  const result = await openEnvironment(
    { environmentId: ENV, omitLayout: true },
    { ...ctx, nativeAgents: { readAgentSeed } as unknown as CommandContext["nativeAgents"] },
    unconditional,
  );
  expect(readAgentSeed).toHaveBeenCalledTimes(1);
  expect(readAgentSeed).toHaveBeenCalledWith({
    environmentId: ENV,
    agent: "codex",
    logicalSessionKey: "env-env-1:a1",
  });
  expect(Schema.decodeUnknownSync(OpenEnvironmentResultSchema)(result)).toEqual({
    layout: null,
    focusedTabId: "a1",
    focused: { kind: "agent", layoutRevision: 3, ...views },
  });
});

describe("the focused native tab's seed", () => {
  const agentLayout = (environmentId: string) =>
    layout("p", {
      ...leaf("p", "a1", []),
      tabs: [
        { id: "a1", type: "agent-native", nativeAgentData: { platform: "codex", environmentId } },
      ],
    });
  const views = {
    state: { status: "snapshot", token: "s" },
    transcript: { status: "snapshot", token: "t" },
  };
  const withAgents = (
    ctx: CommandContext,
    readAgentSeed: (...args: unknown[]) => Promise<unknown>,
  ) => ({ ...ctx, nativeAgents: { readAgentSeed } as unknown as CommandContext["nativeAgents"] });

  test("a tab bound to another environment is never read", async () => {
    const saved = agentLayout("env-2");
    const readAgentSeed = mock(async () => views);
    const { context: ctx } = context({ layout: saved });
    expect(
      await openEnvironment({ environmentId: ENV }, withAgents(ctx, readAgentSeed), unconditional),
    ).toEqual({ layout: saved, focusedTabId: "a1", focused: { kind: "none" } });
    expect(readAgentSeed).not.toHaveBeenCalled();
  });

  test("a failed or empty read falls back to no seed", async () => {
    const saved = agentLayout(ENV);
    const { context: ctx } = context({ layout: saved });
    for (const readAgentSeed of [
      mock(async () => {
        throw new Error("provider gone");
      }),
      mock(async () => null),
    ]) {
      expect(
        await openEnvironment(
          { environmentId: ENV },
          withAgents(ctx, readAgentSeed),
          unconditional,
        ),
      ).toEqual({ layout: saved, focusedTabId: "a1", focused: { kind: "none" } });
      expect(readAgentSeed).toHaveBeenCalledTimes(1);
    }
  });

  test.each([8, 9])(
    "only negotiates a first window from a version 9 envelope (v%i)",
    async (version) => {
      const { context: ctx } = context({ layout: agentLayout(ENV) });
      const read = mock(async (_input: unknown) => views);
      await openEnvironment(
        { environmentId: ENV, firstWindow: { messages: 20, targetBytes: 65536 } },
        withAgents(ctx, read),
        unconditional,
        { domain: "native-sessions", version },
      );
      expect(read.mock.calls[0]?.[0]).toEqual({
        environmentId: ENV,
        agent: "codex",
        logicalSessionKey: "env-env-1:a1",
        ...(version === 9 ? { firstWindow: true } : {}),
      });
    },
  );

  test("a full layout answer carries the layout beside the agent seed", async () => {
    const saved = agentLayout(ENV);
    const { context: ctx } = context({ layout: saved });
    const result = await openEnvironment(
      { environmentId: ENV },
      withAgents(ctx, async () => views),
      unconditional,
    );
    expect(result).toEqual({
      layout: saved,
      focusedTabId: "a1",
      focused: { kind: "agent", layoutRevision: 3, ...views } as never,
    });
    expect(Schema.decodeUnknownSync(OpenEnvironmentResultSchema)(result).layout).toEqual(saved);
  });
});

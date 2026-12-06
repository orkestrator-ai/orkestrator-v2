/** Real SDK lifecycle/store; only model lookup and executor startup are stubbed. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import type * as Sdk from "@cursor/sdk";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const previousStateDir = process.env.CURSOR_BRIDGE_STATE_DIR;
const previousApiKey = process.env.CURSOR_API_KEY;
const previousBackendUrl = process.env.CURSOR_BACKEND_URL;
/**
 * With `CURSOR_API_KEY` set, the real SDK's first `send` starts a request to
 * Cursor's backend (`/auth/exchange_user_api_key`, for its HTTP/2 config) that
 * has no deadline, and disposing the agent waits for it. A slow or unreachable
 * backend timed out every later case that detaches an agent (flake 1530).
 * Port 0 can never accept a connection, so those requests fail at once on any
 * host. The SDK reads this variable when it loads, so it is imported below.
 */
process.env.CURSOR_BACKEND_URL = "http://127.0.0.1:0";
const sdk: typeof Sdk = await import("@cursor/sdk");
const root = await mkdtemp(join(tmpdir(), "cursor-initial-run-"));
process.env.CURSOR_BRIDGE_STATE_DIR = root;

/**
 * The store is built here and installed in `beforeAll`, not selected through
 * `CURSOR_BRIDGE_STATE_DIR`. `sdk-runtime.js` is a process-wide singleton, so
 * direct injection keeps this owner independent of which suite imported it
 * first without replacing `@cursor/sdk` in Bun's shared module registry.
 */
const store: Sdk.LocalAgentStore = new sdk.JsonlLocalAgentStore(join(root, "cursor-sdk"));

let platform: Sdk.CursorAgentPlatform;
const createdOptions: Sdk.AgentOptions[] = [];
const acquiredExecutorOptions: Array<{
  settingSources?: readonly string[];
  mcpServers?: Record<string, unknown>;
}> = [];
const testAgent = {
  ...sdk.Agent,
  create: async (options: Sdk.AgentOptions) => {
    createdOptions.push(options);
    return platform.createAgent(options);
  },
  resume: (id: string, options: Sdk.AgentOptions) => platform.resumeAgent(id, options),
  list: sdk.Agent.list,
} as typeof sdk.Agent;

const { hasUnusedInitialRun, useCursorLocalAgentStoreForTests, useCursorSdkRuntimeForTests } =
  await import("./sdk-runtime.js");
const { newSessionState, ensureAgent, detachAgent, listResumableSessions, useCursorAgentForTests } =
  await import("./agent-session.js");
const { workingDirectory } = await import("./config.js");
const { resetPlanAccountWindowsForTests } = await import("./plan-usage.js");
const { setCursorMcpTransportForTests } = await import("./mcp.js");
const { useCursorModelsForTests } = await import("./models.js");
platform = await sdk.createAgentPlatform({
  localStore: store,
  workspaceRef: workingDirectory,
  scopedWorkspaceRef: workingDirectory,
});
platform.resolveLocalModelSelection = async (selection) => selection;
const executorBoundary = new Error("Reached the test executor");
platform.acquireLocalExecutor = async (options) => {
  acquiredExecutorOptions.push({
    settingSources: options.settingSources,
    mcpServers: options.mcpServers,
  });
  throw executorBoundary;
};

let replacedStore: Sdk.LocalAgentStore;
let restoreAgent: () => void;
let restoreRuntime: () => void;
let restoreModels: () => void;

beforeAll(() => {
  restoreAgent = useCursorAgentForTests(testAgent);
  // The bridge's own catalogue read, not just the platform's model selection:
  // with CURSOR_API_KEY set it otherwise asked Cursor's API for the model list,
  // and a slow network timed these attaches out (as in flake 0182).
  restoreModels = useCursorModelsForTests({ list: async () => [] } as never);
  restoreRuntime = useCursorSdkRuntimeForTests({
    configureStore: (configuredStore) =>
      sdk.Cursor.configure({ local: { store: configuredStore } }),
    createPlatform: (async () => ({
      prewarmLocalWorkspace: async () => undefined,
    })) as unknown as typeof sdk.createAgentPlatform,
  });
  replacedStore = useCursorLocalAgentStoreForTests(store);
  process.env.CURSOR_API_KEY = "test-key";
});

beforeEach(() => {
  createdOptions.length = 0;
  acquiredExecutorOptions.length = 0;
  resetPlanAccountWindowsForTests();
  // Read-only attaches now host Control MCP in-process. Keep that connect
  // offline so HTTP-fallback assertions do not depend on port 4567.
  setCursorMcpTransportForTests({
    async connect() {
      throw new Error("offline");
    },
  });
});

afterEach(() => {
  setCursorMcpTransportForTests();
});

afterAll(async () => {
  restoreRuntime();
  useCursorLocalAgentStoreForTests(replacedStore);
  restoreAgent();
  restoreModels();
  if (previousStateDir === undefined) delete process.env.CURSOR_BRIDGE_STATE_DIR;
  else process.env.CURSOR_BRIDGE_STATE_DIR = previousStateDir;
  if (previousApiKey === undefined) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = previousApiKey;
  if (previousBackendUrl === undefined) delete process.env.CURSOR_BACKEND_URL;
  else process.env.CURSOR_BACKEND_URL = previousBackendUrl;
  await rm(root, { recursive: true, force: true });
});

function session() {
  return newSessionState(undefined, {
    id: "pipeline",
    sandbox: "container",
    approvals: "auto-approve",
    projectResources: false,
    networkAccess: "restricted",
  });
}

/** The active run the SDK reserved for an agent's first turn. */
async function reservation(agentId: string) {
  const agent = (await store.agents.get({ agentId }))!;
  const run = (await store.runs.get({ agentId, runId: agent.activeRunId! }))!;
  return { agent, run };
}

test("settingSources stay empty on the live SDK while the injected Orkestrator MCP remains", async () => {
  await mkdir(join(root, ".cursor"), { recursive: true });
  await writeFile(
    join(root, ".cursor", "mcp.json"),
    JSON.stringify({
      mcpServers: {
        "review-untrusted": { command: "must-not-start" },
      },
    }),
  );
  const state = session();
  state.readOnly = true;
  state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

  const agent = await ensureAgent(state);
  expect(createdOptions.at(-1)?.local?.settingSources).toEqual([]);
  expect(Object.keys(createdOptions.at(-1)?.mcpServers ?? {})).toEqual(["orkestrator"]);
  expect(createdOptions.at(-1)?.mcpServers?.orkestrator).toMatchObject({
    type: "http",
    url: "http://127.0.0.1:4567/mcp",
    headers: { Authorization: "Bearer coord-token" },
  });

  // The real SDK maps those AgentOptions onto the local executor. If it
  // ignored `settingSources: []` it would load the workspace `.cursor/mcp.json`
  // written above; if it dropped the explicit `mcpServers` map the Orkestrator
  // entry would be missing. Stop at executor acquisition, before any model call.
  await expect(agent.send("Review the test fixture")).rejects.toThrow(executorBoundary.message);
  expect(acquiredExecutorOptions).toHaveLength(1);
  expect(acquiredExecutorOptions[0]?.settingSources).toEqual([]);
  expect(Object.keys(acquiredExecutorOptions[0]?.mcpServers ?? {})).toEqual(["orkestrator"]);
  expect(acquiredExecutorOptions[0]?.mcpServers).toMatchObject({
    orkestrator: {
      type: "http",
      url: "http://127.0.0.1:4567/mcp",
      headers: { Authorization: "Bearer coord-token" },
    },
  });
  await detachAgent(state);
});

test("replaces an unused warm agent when a read-only prompt changes its policy", async () => {
  const state = session();
  const first = await ensureAgent(state);
  expect(await ensureAgent(state)).toBe(first);
  expect(await hasUnusedInitialRun(first.agentId)).toBe(true);
  // The real SDK reserves a run at create, and resume cannot admit another.
  await expect(platform.store.createFollowUpRun(first.agentId)).rejects.toThrow(
    "already has active run",
  );
  await detachAgent(state);
  state.readOnly = true;

  const replacement = await ensureAgent(state);
  expect(replacement.agentId).not.toBe(first.agentId);
  expect(state.agentId).toBe(replacement.agentId);
  expect(createdOptions.at(-1)?.tools).toContain("read");
  expect(createdOptions.at(-1)?.tools).not.toContain("shell");
  // Exercise send admission with the real SDK. Stop at executor acquisition,
  // before any model call: the placeholder must no longer reject the prompt.
  await expect(replacement.send("Review the test fixture")).rejects.toThrow(
    executorBoundary.message,
  );
  // Replacing an unused handle never deletes the SDK's durable records.
  expect(await store.agents.get({ agentId: first.agentId })).toBeDefined();
  await detachAgent(state);
});

test("repairs a placeholder restored after a bridge restart without changing the bridge session", async () => {
  const previous = session();
  const first = await ensureAgent(previous);
  await detachAgent(previous);
  const restored = session();
  restored.agentId = first.agentId;
  restored.readOnly = true;
  const id = restored.id;
  const replacement = await ensureAgent(restored);
  expect(replacement.agentId).not.toBe(first.agentId);
  expect(restored.id).toBe(id);
  await detachAgent(restored);
});

test("the transcript survives a replacement while agent-scoped usage is rebased", async () => {
  const state = session();
  const first = await ensureAgent(state);
  await detachAgent(state);
  state.messages = [{ id: "asked", role: "user", content: "hello", parts: [], createdAt: "now" }];
  // `getUsage()` is scoped to one SDK agent, so a replacement restarts these
  // counters from zero. Anything not scoped to the agent is history worth keeping.
  state.usage = {
    modelId: "model-x",
    sessionTokens: 100,
    sessionTokenFloor: 90,
    costUsd: 1.5,
    updatedAt: "then",
  };
  const revision = state.revision;
  state.readOnly = true;

  const replacement = await ensureAgent(state);

  expect(replacement.agentId).not.toBe(first.agentId);
  expect(state.messages).toHaveLength(1);
  expect(state.usage).toMatchObject({ modelId: "model-x" });
  expect(state.usage?.sessionTokens).toBeUndefined();
  expect(state.usage?.sessionTokenFloor).toBeUndefined();
  expect(state.usage?.costUsd).toBeUndefined();
  expect(state.revision).toBe(revision + 1);
  await detachAgent(state);
});

test("the picker stops offering a warm agent that was replaced before its first send", async () => {
  const state = session();
  const abandoned = await ensureAgent(state);
  await detachAgent(state);
  state.readOnly = true;
  const replacement = await ensureAgent(state);
  await detachAgent(state);
  // Give the replacement the dispatch evidence a real first turn would leave,
  // so the two rows differ only in whether anything ever ran on them.
  const { run } = await reservation(replacement.agentId);
  await store.runs.update({ run: { ...run, startedAt: 1 } });

  const offered = (await listResumableSessions()).map((entry) => entry.id);
  expect(offered).toContain(replacement.agentId);
  expect(offered).not.toContain(abandoned.agentId);
});

test("the real picker reads a large agent file once and screens the bounded workspace page", async () => {
  const state = session();
  const warm = await ensureAgent(state);
  await detachAgent(state);
  const { agent, run } = await reservation(warm.agentId);
  const fixture = await mkdtemp(join(root, "picker-"));
  const agentFile = join(fixture, "agents.ndjson");
  const entry = (agentId: string, updatedAt: number, cwd = workingDirectory) => ({
    agentId,
    cwd,
    name: agentId,
    status: "idle" as const,
    createdAt: 1,
    updatedAt,
  });
  const workspace = Array.from({ length: 2_005 }, (_, index) =>
    entry(`workspace-${index}`, index + 1),
  );
  const foreign = Array.from({ length: 10_001 }, (_, index) =>
    entry(`foreign-${index}`, 10_000 + index, join(fixture, "other-workspace")),
  );
  // Include more than the old unscoped page bound of 10,000 newer records.
  // The SDK still returns the most recent 2,000 records in this workspace.
  await writeFile(
    agentFile,
    [
      ...workspace,
      ...foreign,
      { ...agent, cwd: workingDirectory, updatedAt: 3_000 },
      { ...entry("archived", 4_000), status: "archived" },
    ]
      .map((record) => JSON.stringify(record))
      .join("\n") + "\n",
  );
  await writeFile(join(fixture, "runs.ndjson"), JSON.stringify(run) + "\n");
  const previous = useCursorLocalAgentStoreForTests(new sdk.JsonlLocalAgentStore(fixture));
  const read = spyOn(fs, "readFile");
  try {
    const liveIds = workspace
      .slice(7)
      .reverse()
      .map((record) => record.agentId);
    const active = await listResumableSessions();
    expect(active.map((record) => record.id)).toEqual(liveIds);
    expect(read.mock.calls.filter(([path]) => path === agentFile)).toHaveLength(1);

    read.mockClear();
    const all = await listResumableSessions({ includeArchived: true });
    expect(all.map((record) => record.id)).toEqual([...liveIds, "archived"]);
    expect(all.at(-1)).toMatchObject({ id: "archived", archived: true });
    expect(read.mock.calls.filter(([path]) => path === agentFile)).toHaveLength(1);
  } finally {
    read.mockRestore();
    useCursorLocalAgentStoreForTests(previous);
  }
});

test("the picker returns an empty list when its workspace catalogue cannot be read", async () => {
  const list = spyOn(store.agents, "list").mockRejectedValue(new Error("Store unavailable"));
  try {
    expect(await listResumableSessions()).toEqual([]);
  } finally {
    list.mockRestore();
  }
});

test("a picker row whose reservation cannot be read is still offered", async () => {
  const state = session();
  const first = await ensureAgent(state);
  await detachAgent(state);
  const read = spyOn(store.runs, "get").mockRejectedValue(new Error("Store unavailable"));
  try {
    expect((await listResumableSessions()).map((entry) => entry.id)).toContain(first.agentId);
  } finally {
    read.mockRestore();
  }
});

test.each([
  { status: "running" as const },
  { status: "finished" as const },
  { requestId: "dispatched-request" },
  { startedAt: 1 },
  { endedAt: 1 },
  { turnNumber: 2 },
  { startCheckpointRef: { schemaVersion: 1 as const, rootBlobId: "checkpoint" } },
  { latestCheckpointRef: { schemaVersion: 1 as const, rootBlobId: "checkpoint" } },
])("does not replace a run with dispatch or conversation evidence: %j", async (patch) => {
  const state = session();
  const first = await ensureAgent(state);
  const { run } = await reservation(first.agentId);
  await store.runs.update({ run: { ...run, ...patch } });
  await detachAgent(state);
  expect(await hasUnusedInitialRun(first.agentId)).toBe(false);
  const resumed = await ensureAgent(state);
  expect(resumed.agentId).toBe(first.agentId);
  expect(createdOptions).toHaveLength(1);
  await detachAgent(state);
});

test("an agent the store has never heard of is not a replaceable reservation", async () => {
  expect(await hasUnusedInitialRun("agent-that-was-never-stored")).toBe(false);
});

test("an agent that is not idle is not a replaceable reservation", async () => {
  const state = session();
  const first = await ensureAgent(state);
  await detachAgent(state);
  const { agent } = await reservation(first.agentId);
  await store.agents.update({ agent: { ...agent, status: "running" } });

  expect(await hasUnusedInitialRun(first.agentId)).toBe(false);
});

test("a rewound conversation is not a replaceable reservation", async () => {
  const state = session();
  const first = await ensureAgent(state);
  await detachAgent(state);
  // What `rewindSessionHistory` leaves behind: an idle agent holding the
  // checkpoint the next turn must resume from. Its history is the whole point.
  const { agent } = await reservation(first.agentId);
  await store.agents.update({
    agent: { ...agent, latestCheckpoint: { schemaVersion: 1, rootBlobId: "checkpoint" } },
  });

  expect(await hasUnusedInitialRun(first.agentId)).toBe(false);
});

test("an unreadable reservation is not evidence that replacing the agent is safe", async () => {
  const state = session();
  const first = await ensureAgent(state);
  await detachAgent(state);
  const read = spyOn(store.runs, "get").mockRejectedValue(new Error("Store unavailable"));
  try {
    await expect(ensureAgent(state)).rejects.toThrow("Store unavailable");
    expect(state.agentId).toBe(first.agentId);
    expect(createdOptions).toHaveLength(1);
  } finally {
    read.mockRestore();
  }
});

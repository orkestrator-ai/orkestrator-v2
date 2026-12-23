import { fakeAgent } from "./testing/fake-agent.js";
import { noteRowRevised, revisedRowIds } from "./transcript.js";
/**
 * Attaching, resuming, and replaying an existing agent's history.
 *
 * Resume is the path a user reaches through the session picker, and its replay
 * is best-effort by design — the model keeps its own context regardless of what
 * this transcript shows, so a history read that fails must still leave a
 * working session rather than a failed resume. That "degrade, never throw"
 * rule is only worth anything if it is actually exercised, which is what this
 * file does.
 *
 * SDK surfaces are injected through the bridge's test seams so this owner is
 * independent of Bun's process-wide module registry.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { Agent, type LocalAgentStore } from "@cursor/sdk";
import { PolicyWideningRefusedError } from "@orkestrator/protocol/execution-policy-narrowing";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const previousApiKey = process.env.CURSOR_API_KEY;
const previousStateDir = process.env.CURSOR_BRIDGE_STATE_DIR;
const previousCredentialFile = process.env.CURSOR_BRIDGE_AUTH_FILE;
const previousExecutionPolicy = process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
const previousMcpUrl = process.env.ORKESTRATOR_AGENT_MCP_URL;
const previousMcpToken = process.env.ORKESTRATOR_AGENT_MCP_TOKEN;
const bridgeStateRoot = join(tmpdir(), `cursor-bridge-sdk-test-${process.pid}`);
process.env.CURSOR_BRIDGE_STATE_DIR = bridgeStateRoot;
process.env.CURSOR_BRIDGE_AUTH_FILE = join(bridgeStateRoot, "missing-auth.json");

let listed: { items: unknown[] } = { items: [] };
let runs: { items: unknown[] } = { items: [] };
let listRunsFails = false;
let resumeFails = false;
const created: Array<Record<string, unknown>> = [];
const resumed: string[] = [];
const resumedOptions: Array<Record<string, unknown>> = [];
let storedRuns: Array<Record<string, unknown>> = [];
/** A further page of stored runs, which the checkpoint fallback must refuse. */
let storedRunsCursor: string | undefined;
/** Makes the checkpoint read itself fail. */
let checkpointFailure: Error | undefined;
const deletedRunBatches: string[][] = [];
let updatedAgent: Record<string, unknown> | undefined;
const configuredStores: unknown[] = [];
const platformOptions: Array<Record<string, unknown>> = [];
const prewarmOptions: Array<Record<string, unknown>> = [];
const sandboxBootstrapOptions: Array<Record<string, unknown>> = [];
let prewarmFails = false;
/** Errors the next workspace warm-ups throw, in order (SDK 1.5.3 MCP policy refusals). */
let prewarmRefusals: Error[] = [];
/** The inline MCP server names each warm-up saw, read when it ran. */
const prewarmMcpNames: string[][] = [];
let warmWorkspaceReleases = 0;

function fakeSdkAgent(agentId: string) {
  return {
    agentId,
    send: async () => undefined,
    getUsage: async () => ({
      usage: {
        inputTokens: 80,
        outputTokens: 20,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 100,
      },
      cost: { rawCostCents: 5, chargedCents: 5 },
      runs: [],
    }),
    [Symbol.asyncDispose]: async () => undefined,
  };
}

class FakeJsonlLocalAgentStore {
  readonly agents = {
    get: async () => ({ agentId: "agent-1", latestCheckpoint: "latest" }),
    update: async ({ agent }: { agent: Record<string, unknown> }) => {
      updatedAgent = agent;
    },
  };
  readonly checkpoints = {};
  readonly runs = {
    list: async () => ({ items: storedRuns, nextCursor: storedRunsCursor }),
    delete: async ({ filter }: { filter: { runIds: string[] } }) => {
      deletedRunBatches.push(filter.runIds);
    },
  };
  readonly runEvents = { delete: async () => undefined };

  constructor(_root: string) {}
}

const createTestPlatform = async (options: Record<string, unknown>) => {
  platformOptions.push(options);
  return {
    prewarmLocalWorkspace: async (options: Record<string, unknown>) => {
      // Sandbox discovery has no model, tools or MCP configuration and
      // releases its own lease before the session's workspace is warmed.
      if (!("model" in options)) {
        sandboxBootstrapOptions.push(options);
        return async () => {};
      }
      prewarmOptions.push(options);
      prewarmMcpNames.push(Object.keys((options.mcpServers as object | undefined) ?? {}));
      const refusal = prewarmRefusals.shift();
      if (refusal) throw refusal;
      if (prewarmFails) throw new Error("workspace scan unavailable");
      return async () => {
        warmWorkspaceReleases += 1;
      };
    },
  };
};

let checkpointMessages: unknown[] = [];
const testAgentShape = {
  messages: {
    list: async () => {
      if (checkpointFailure) throw checkpointFailure;
      return checkpointMessages;
    },
  },
  create: async (options: Record<string, unknown>) => {
    created.push(options);
    return fakeSdkAgent("created-agent");
  },
  resume: async (agentId: string, options: Record<string, unknown>) => {
    resumed.push(agentId);
    resumedOptions.push(options);
    if (resumeFails) throw new Error("no such agent");
    return fakeSdkAgent(agentId);
  },
  list: async () => listed,
  listRuns: async () => {
    if (listRunsFails) throw new Error("history unavailable");
    return runs;
  },
};
const testAgent = testAgentShape as unknown as typeof Agent;

const { MAX_TOOL_ARGUMENT_BYTES, MAX_TOOL_TITLE_BYTES, workingDirectory } =
  await import("./config.js");
const {
  applyComposerPatch,
  createSession,
  CURSOR_READ_ONLY_TOOLS,
  cursorDeniedTools,
  detachAgent,
  ensureAgent,
  listResumableSessions,
  newSessionState,
  resolveCursorExecutionPolicy,
  resumeSession,
  rewindSessionHistory,
  SessionConflictError,
  setCursorMcpConfigHomeForTests,
  setCursorSkillsProjectForTests,
  cursorMcpConfigFingerprint,
  publicCursorMcpConfig,
  setCursorMcpFingerprintForTests,
  useCursorAgentForTests,
} = await import("./agent-session.js");
const { cursorPromptText, dispatchPrompt, refreshAgentUsage } = await import("./prompt.js");
const {
  resetCursorSandboxBootstrapForTests,
  useCursorLocalAgentStoreForTests,
  useCursorSdkRuntimeForTests,
} = await import("./sdk-runtime.js");
const { resetPlanAccountWindowsForTests } = await import("./plan-usage.js");
const { useCursorModelsForTests } = await import("./models.js");
const { useCursorCredentialRuntimeForTests } = await import("./credentials.js");
const { loadPersistedState, persistBarrier } = await import("./persistence.js");
const { clientSessionKeys, sessions } = await import("./state.js");
const { setCursorMcpTimeoutsForTests, setCursorMcpTransportForTests } = await import("./mcp.js");
const { RESUME_FELL_BACK_NOTICE } = await import("./translate.js");
const { useChangeEvidenceForTests } = await import("./change-evidence.js");
const { ChangeEvidenceSpool } =
  await import("@orkestrator/protocol/node/change-tracking/evidence-spool");

const testStore = new FakeJsonlLocalAgentStore(
  join(bridgeStateRoot, "cursor-sdk"),
) as unknown as LocalAgentStore;
let restoreAgent: () => void;
let restoreModels: () => void;
let restoreRuntime: () => void;
let restoreCredentials: () => void;
let previousStore: LocalAgentStore;

beforeAll(() => {
  restoreAgent = useCursorAgentForTests(testAgent);
  restoreModels = useCursorModelsForTests({
    list: async () => [],
  } as typeof import("@cursor/sdk").Cursor.models);
  restoreRuntime = useCursorSdkRuntimeForTests({
    configureStore: (store) => configuredStores.push(store),
    createPlatform:
      createTestPlatform as unknown as typeof import("@cursor/sdk").createAgentPlatform,
  });
  previousStore = useCursorLocalAgentStoreForTests(testStore);
  restoreCredentials = useCursorCredentialRuntimeForTests({
    store: {
      load: async () => undefined,
      save: async () => undefined,
      clear: async () => undefined,
    },
    auth: { login: async () => undefined, logout: async () => undefined } as never,
  });
});

const configHome = join(bridgeStateRoot, "config-home");

beforeEach(async () => {
  // The MCP configuration fingerprint must never read the operator's home.
  await rm(configHome, { recursive: true, force: true });
  setCursorMcpConfigHomeForTests(configHome);
  setCursorMcpFingerprintForTests();
  resetPlanAccountWindowsForTests();
  // The barrier is primed once per process by design, so without this only
  // the first attaching test could observe whether an attach primes it.
  resetCursorSandboxBootstrapForTests();
  sessions.clear();
  clientSessionKeys.clear();
  process.env.CURSOR_API_KEY = "test-key";
  listed = { items: [] };
  runs = { items: [] };
  listRunsFails = false;
  resumeFails = false;
  created.length = 0;
  resumed.length = 0;
  resumedOptions.length = 0;
  storedRuns = [];
  storedRunsCursor = undefined;
  checkpointFailure = undefined;
  checkpointMessages = [];
  deletedRunBatches.length = 0;
  updatedAgent = undefined;
  prewarmOptions.length = 0;
  sandboxBootstrapOptions.length = 0;
  prewarmFails = false;
  prewarmRefusals = [];
  prewarmMcpNames.length = 0;
  warmWorkspaceReleases = 0;
  delete process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
  delete process.env.ORKESTRATOR_AGENT_MCP_URL;
  delete process.env.ORKESTRATOR_AGENT_MCP_TOKEN;
  setCursorMcpTransportForTests();
  setCursorMcpTimeoutsForTests();
});

test("restoring injected runtime dependencies reinstates the prior SDK configure callback", () => {
  const innerConfigured: unknown[] = [];
  const restore = useCursorSdkRuntimeForTests({
    configureStore: (store) => innerConfigured.push(store),
    createPlatform:
      createTestPlatform as unknown as typeof import("@cursor/sdk").createAgentPlatform,
  });
  const replacement = new FakeJsonlLocalAgentStore("unused") as unknown as LocalAgentStore;
  const replaced = useCursorLocalAgentStoreForTests(replacement);
  expect(innerConfigured).toEqual([replacement]);

  restore();
  const configuredBeforeRestore = configuredStores.length;
  useCursorLocalAgentStoreForTests(replaced);
  expect(configuredStores.slice(configuredBeforeRestore)).toEqual([testStore]);
});

describe("rewindSessionHistory", () => {
  test("uses the selected message run id instead of its bounded transcript position", async () => {
    const state = newSessionState();
    state.agentId = "agent-1";
    state.droppedMessages = 20;
    state.transcriptTruncated = true;
    state.messages = [
      {
        id: "selected",
        role: "user",
        content: "later",
        parts: [],
        createdAt: "now",
        runId: "run-2",
      },
      { id: "answer", role: "assistant", content: "ok", parts: [], createdAt: "now" },
    ];
    storedRuns = [
      { runId: "unsupported", turnNumber: 0, startCheckpointRef: "cp-0" },
      { runId: "run-1", turnNumber: 1, startCheckpointRef: "cp-1" },
      { runId: "run-2", turnNumber: 2, startCheckpointRef: "cp-2" },
      { runId: "run-3", turnNumber: 3, startCheckpointRef: "cp-3" },
    ];

    noteRowRevised(state, "selected");
    expect(revisedRowIds(state)).toEqual(["selected"]);
    await rewindSessionHistory(state, "selected");
    expect(revisedRowIds(state)).toBeUndefined();

    expect(updatedAgent?.latestCheckpoint).toBe("cp-2");
    expect(deletedRunBatches).toEqual([["run-2", "run-3"]]);
  });

  test("resends general instructions on the same agent after a persisted rewind", async () => {
    const state = newSessionState();
    const agent = fakeAgent();
    state.agentId = agent.agentId;
    state.loadsProjectRules = true;
    sessions.set(state.id, state);

    for (const [index, text] of ["first", "second"].entries()) {
      // The route places the user row before dispatch. The fake uses a fixed run id.
      const row = {
        id: text,
        role: "user" as const,
        content: text,
        parts: [],
        createdAt: "now",
        runId: `run-${index + 1}`,
      };
      state.messages.push(row);
      const handle = await dispatchPrompt(state, agent, { prompt: text, images: [] });
      await handle.completion;
    }
    storedRuns = [
      { runId: "run-1", turnNumber: 1, startCheckpointRef: "cp-1" },
      { runId: "run-2", turnNumber: 2, startCheckpointRef: "cp-2" },
    ];
    const frame = "<orkestrator-system-instructions>";
    expect(agent.sends[0]?.message).toMatchObject({ text: expect.stringContaining(frame) });
    expect(agent.sends[1]?.message).toMatchObject({ text: "second" });
    await persistBarrier();

    await rewindSessionHistory(state, "first");
    expect(updatedAgent?.latestCheckpoint).toBe("cp-1");
    expect(state.generalInstructions).toBeUndefined();
    sessions.clear();
    await loadPersistedState();
    const restored = sessions.get(state.id)!;
    expect(restored.agentId).toBe(agent.agentId);
    expect(restored.generalInstructions).toBeUndefined();
    restored.loadsProjectRules = true;
    const handle = await dispatchPrompt(restored, agent, { prompt: "third", images: [] });
    await handle.completion;
    expect(agent.sends[2]?.message).toMatchObject({ text: expect.stringContaining(frame) });
  });

  test("fails closed when a message has no originating run id", async () => {
    const state = newSessionState();
    state.agentId = "agent-1";
    state.messages = [{ id: "legacy", role: "user", content: "old", parts: [], createdAt: "now" }];

    await expect(rewindSessionHistory(state, "legacy")).rejects.toThrow("cannot safely map");
    expect(deletedRunBatches).toEqual([]);
  });
});

test("a Cursor model change clears parameters from the previous model", () => {
  const state = newSessionState();
  state.composer.selectedModelId = "model-a";
  state.composer.parameterValues = { variant: "special", thinking: "high" };

  applyComposerPatch(state, { modelId: "model-b" });

  expect(state.composer.parameterValues).toEqual({});
});

afterAll(async () => {
  sessions.clear();
  restoreRuntime();
  useCursorLocalAgentStoreForTests(previousStore);
  restoreModels();
  restoreAgent();
  restoreCredentials();
  if (previousApiKey === undefined) delete process.env.CURSOR_API_KEY;
  else process.env.CURSOR_API_KEY = previousApiKey;
  if (previousStateDir === undefined) delete process.env.CURSOR_BRIDGE_STATE_DIR;
  else process.env.CURSOR_BRIDGE_STATE_DIR = previousStateDir;
  if (previousCredentialFile === undefined) delete process.env.CURSOR_BRIDGE_AUTH_FILE;
  else process.env.CURSOR_BRIDGE_AUTH_FILE = previousCredentialFile;
  if (previousExecutionPolicy === undefined) delete process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY;
  else process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = previousExecutionPolicy;
  if (previousMcpUrl === undefined) delete process.env.ORKESTRATOR_AGENT_MCP_URL;
  else process.env.ORKESTRATOR_AGENT_MCP_URL = previousMcpUrl;
  if (previousMcpToken === undefined) delete process.env.ORKESTRATOR_AGENT_MCP_TOKEN;
  else process.env.ORKESTRATOR_AGENT_MCP_TOKEN = previousMcpToken;
  await rm(bridgeStateRoot, { recursive: true, force: true });
});

/** A conversation turn in the shape `run.conversation()` returns. */
function conversationRun(turns: unknown[], supports = true) {
  return {
    supports: () => supports,
    conversation: async () => turns,
  };
}

function mcpServerNames(options: Record<string, unknown> | undefined): string[] {
  const servers = options?.mcpServers;
  return servers && typeof servers === "object" ? Object.keys(servers).sort() : [];
}

/** The container boundary a pipeline session runs behind. */
const containerPolicy = {
  id: "pipeline",
  sandbox: "container",
  approvals: "auto-approve",
  projectResources: true,
  networkAccess: "restricted",
} as const;

describe("ensureAgent", () => {
  test("translates denied capabilities into Cursor's SDK tool vocabulary", () => {
    expect(
      cursorDeniedTools({
        id: "pipeline",
        sandbox: "provider",
        approvals: "auto-approve",
        projectResources: false,
        capabilityPolicy: {
          deny: ["file.write", "file.patch", "shell.mutate", "network"],
        },
        toolPolicy: { deny: ["Write", "apply_patch", "unknown-provider-tool"] },
        networkAccess: "restricted",
      }),
    ).toEqual(["edit", "delete", "applyAgentDiff", "task", "shell", "webFetch", "webSearch"]);
  });

  test("removes the sub-agent tool for a subagents denial in either wire form", () => {
    const policy = {
      id: "pipeline" as const,
      sandbox: "provider" as const,
      approvals: "auto-approve" as const,
      projectResources: false,
      networkAccess: "full" as const,
    };
    expect(
      cursorDeniedTools({ ...policy, capabilityPolicy: { deny: ["subagents", "git.push"] } }),
    ).toEqual(["task"]);
    // The backend's wire form for a bridge that may predate the name.
    expect(
      cursorDeniedTools({
        ...policy,
        capabilityPolicy: { deny: [], extendedDeny: ["subagents", "mcp:docs", "future.thing"] },
      }),
    ).toEqual(["task"]);
  });

  test("refuses to attach without a credential, with a message naming the fix", async () => {
    delete process.env.CURSOR_API_KEY;
    const state = newSessionState();
    await expect(ensureAgent(state)).rejects.toThrow(/Settings/);
  });

  /**
   * Attach is reachable from the prompt route, the config route and the
   * explicit attach route, so two callers racing is ordinary rather than a
   * corner case. Without the shared in-flight promise each would see a null
   * agent and start a second one.
   */
  test("two concurrent callers share one attach", async () => {
    const state = newSessionState();
    const [first, second] = await Promise.all([ensureAgent(state), ensureAgent(state)]);
    expect(first).toBe(second);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ local: { cwd: workingDirectory } });
    expect(platformOptions).toEqual([
      expect.objectContaining({
        localStore: testStore,
        workspaceRef: workingDirectory,
        scopedWorkspaceRef: workingDirectory,
      }),
    ]);
    expect(prewarmOptions).toHaveLength(1);
    const { name: _name, ...createdOptions } = created[0]!;
    expect(prewarmOptions[0]).toEqual(createdOptions);
    expect(prewarmOptions[0]).toMatchObject({
      local: { sandboxOptions: { enabled: true } },
    });
    expect(state.workspaceWarmRelease).toBeFunction();
    // The session's own warm-up is sandbox-enabled and registers the helper,
    // so no probe precedes it. Probing anyway would repeat the workspace scan,
    // the dominant cost of the first attach on a large checkout.
    expect(sandboxBootstrapOptions).toEqual([]);

    await detachAgent(state);
    expect(warmWorkspaceReleases).toBe(1);
    expect(state.workspaceWarmRelease).toBeUndefined();
  });

  test("primes sandbox discovery before an unsandboxed preparation", async () => {
    const state = newSessionState(undefined, {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    });

    await ensureAgent(state);

    expect(sandboxBootstrapOptions).toEqual([
      {
        apiKey: "test-key",
        local: {
          cwd: workingDirectory,
          settingSources: [],
          sandboxOptions: { enabled: true },
          autoReview: false,
        },
      },
    ]);
    expect(prewarmOptions).toHaveLength(1);

    await detachAgent(state);
    expect(warmWorkspaceReleases).toBe(1);
    expect(state.workspaceWarmRelease).toBeUndefined();
  });

  test("a provider attach leaves the barrier available for a later unsandboxed attach", async () => {
    const providerState = newSessionState();
    const unsandboxedState = newSessionState(undefined, {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    });

    await ensureAgent(providerState);
    expect(prewarmOptions[0]).toMatchObject({
      local: { sandboxOptions: { enabled: true } },
    });
    expect(sandboxBootstrapOptions).toEqual([]);

    await ensureAgent(unsandboxedState);
    expect(prewarmOptions[1]).toMatchObject({
      local: { sandboxOptions: { enabled: false } },
    });
    expect(sandboxBootstrapOptions).toHaveLength(1);

    await Promise.all([detachAgent(providerState), detachAgent(unsandboxedState)]);
    expect(warmWorkspaceReleases).toBe(2);
  });

  test("passes the connection-state listener on create and on resume", async () => {
    const fresh = newSessionState();
    await ensureAgent(fresh);
    expect((created[0]?.local as Record<string, unknown>)?.onConnectionStateChange).toBeFunction();

    const returning = newSessionState();
    returning.agentId = "agent-1";
    await ensureAgent(returning);
    expect(
      (resumedOptions[0]?.local as Record<string, unknown>)?.onConnectionStateChange,
    ).toBeFunction();
  });

  /**
   * SDK 1.5.3 fails the workspace start when the team's MCP policy refuses an
   * inline server. The session names what was refused and why, and starts
   * without it, rather than failing every send.
   */
  test("starts without inline MCP servers the team's policy refused, and says so", async () => {
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    const refusal = Object.assign(new Error("Inline mcpServers were rejected"), {
      name: "InlineMcpServersBlockedError",
      servers: [{ name: "orkestrator", reason: "teamNetworkAllowlist", message: "not allowed" }],
    });
    // The SDK rethrows it wrapped, with the refusal as the cause.
    prewarmRefusals = [Object.assign(new Error("workspace failed"), { cause: refusal })];

    await expect(ensureAgent(state)).resolves.toMatchObject({ agentId: "created-agent" });

    // Warmed once with the server, once without; created without it.
    expect(prewarmMcpNames).toEqual([["orkestrator"], []]);
    expect(created[0]?.mcpServers).toBeUndefined();
    expect(state.mcpServerNames).toEqual([]);
    const { publicRuntime } = await import("./public.js");
    expect(publicRuntime(state).notices).toContainEqual(
      expect.objectContaining({
        id: "cursor-inline-mcp-blocked",
        code: "config-not-applied",
        severity: "error",
        source: "provider",
        subject: "orkestrator",
        message: expect.stringContaining("orkestrator (not on the team network allowlist)"),
      }),
    );

    // A later attach under the same configuration leaves it out up front.
    await detachAgent(state);
    await ensureAgent(state);
    expect(prewarmMcpNames).toEqual([["orkestrator"], [], []]);
  });

  test("continues attaching when the optional workspace warm-up fails", async () => {
    const state = newSessionState();
    prewarmFails = true;

    await expect(ensureAgent(state)).resolves.toMatchObject({ agentId: "created-agent" });
    expect(prewarmOptions).toHaveLength(1);
    expect(state.workspaceWarmRelease).toBeUndefined();
  });

  test("the retired sandbox and project-settings env overrides change nothing", () => {
    const host = {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    } as const;
    const before = resolveCursorExecutionPolicy(host);
    process.env.CURSOR_BRIDGE_SANDBOX = "1";
    process.env.CURSOR_BRIDGE_PROJECT_SETTINGS = "1";
    try {
      expect(resolveCursorExecutionPolicy(host)).toEqual(before);
      expect(before).toMatchObject({ sandbox: "none", projectResources: false });
    } finally {
      delete process.env.CURSOR_BRIDGE_SANDBOX;
      delete process.env.CURSOR_BRIDGE_PROJECT_SETTINGS;
    }
  });

  test("preserves interactive approvals and fails deny-mode escalation closed", async () => {
    const ask = resolveCursorExecutionPolicy({
      id: "interactive-host",
      sandbox: "provider",
      approvals: "ask",
      projectResources: false,
      networkAccess: "full",
    });
    expect(ask.approvals).toBe("ask");
    expect(resolveCursorExecutionPolicy({ ...ask, sandbox: "none" }).approvals).toBe("ask");

    const denied = newSessionState(undefined, {
      id: "interactive-host",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      networkAccess: "restricted",
    });
    await expect(ensureAgent(denied)).rejects.toThrow("refused before attach");
    expect(created).toHaveLength(0);
  });

  test("forces the provider sandbox for restricted network policy", () => {
    const effective = resolveCursorExecutionPolicy({
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "restricted",
    });
    expect(effective.sandbox).toBe("provider");
    expect(effective.note).toContain("restricted network access");
  });

  test("uses an SDK-valid allowlist with the outer container boundary for read-only sessions", async () => {
    const state = newSessionState(undefined, {
      id: "pipeline",
      sandbox: "container",
      approvals: "auto-approve",
      projectResources: true,
      networkAccess: "restricted",
    });
    state.readOnly = true;

    await ensureAgent(state);

    expect(created[0]).toMatchObject({
      local: {
        sandboxOptions: { enabled: false },
        settingSources: [],
      },
      tools: [
        "read",
        "grep",
        "glob",
        "ls",
        "readLints",
        "semSearch",
        "readTodos",
        "askQuestion",
        "await",
        "mcp",
      ],
    });
    expect(created[0]).not.toHaveProperty("disallowedTools");
    expect(sandboxBootstrapOptions).toHaveLength(0);
  });

  test("local read-only reviews retain the provider sandbox and closed tool allowlist", async () => {
    const state = newSessionState(undefined, {
      id: "pipeline",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    });
    state.readOnly = true;

    await ensureAgent(state);

    for (const tool of ["shell", "edit", "task", "webFetch", "webSearch"]) {
      expect(created[0]?.tools).not.toContain(tool);
    }
    expect(created[0]).toMatchObject({
      local: { sandboxOptions: { enabled: true }, autoReview: false, settingSources: [] },
      tools: expect.arrayContaining(["read", "grep", "glob", "ls", "mcp"]),
    });
  });

  test("the coordinator process override does not re-enable a nested container sandbox", async () => {
    process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = "coordinator-read-only";
    const state = newSessionState(undefined, {
      id: "pipeline",
      sandbox: "container",
      approvals: "auto-approve",
      projectResources: true,
      networkAccess: "restricted",
    });
    state.readOnly = true;

    await ensureAgent(state);

    expect(created[0]).toMatchObject({
      local: { sandboxOptions: { enabled: false }, settingSources: [] },
      tools: expect.arrayContaining(["read", "grep", "glob", "ls", "mcp"]),
    });
  });

  test("a coordinator agent is never offered web search or web fetch", async () => {
    // Both run through Cursor's servers, so the sandbox cannot stop them; the
    // closed allowlist is what does, and it must never grow to include them.
    process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = "coordinator-read-only";
    const state = newSessionState(undefined, {
      id: "coordinator-read-only",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      capabilityPolicy: { deny: ["file.write", "file.patch", "shell.mutate", "network"] },
      networkAccess: "restricted",
    });
    state.readOnly = true;

    await ensureAgent(state);

    for (const tool of ["webFetch", "webSearch", "task", "shell"]) {
      expect(CURSOR_READ_ONLY_TOOLS as readonly string[]).not.toContain(tool);
      expect(created[0]?.tools).not.toContain(tool);
    }
    expect(created[0]?.tools).toEqual([...CURSOR_READ_ONLY_TOOLS]);
  });

  test("a researching coordinator adds web search to the allowlist, never web fetch", async () => {
    process.env.ORKESTRATOR_BRIDGE_EXECUTION_POLICY = "coordinator-read-only";
    process.env.ORKESTRATOR_COORDINATOR_WEB_RESEARCH = "search";
    try {
      const state = newSessionState(undefined, {
        id: "coordinator-read-only",
        sandbox: "provider",
        approvals: "deny",
        projectResources: false,
        networkAccess: "restricted",
      });
      state.readOnly = true;

      await ensureAgent(state);

      expect(created[0]?.tools).toEqual([...CURSOR_READ_ONLY_TOOLS, "webSearch"]);
      expect(created[0]?.tools).not.toContain("webFetch");
      // What the session reports to the information panel says the same.
      expect(resolveCursorExecutionPolicy(undefined).capabilityPolicy?.allow).toEqual([
        "web.search",
      ]);
    } finally {
      delete process.env.ORKESTRATOR_COORDINATOR_WEB_RESEARCH;
    }
  });

  test("a session created read-only warms its first agent behind the allowlist", async () => {
    const state = await createSession(undefined, undefined, containerPolicy, true);

    await ensureAgent(state);

    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      local: { sandboxOptions: { enabled: false }, settingSources: [] },
      tools: expect.arrayContaining(["read", "grep", "glob", "ls", "mcp"]),
    });
    expect(created[0]).not.toHaveProperty("disallowedTools");
    expect(created[0]?.tools).not.toEqual(expect.arrayContaining(["write", "shell"]));
  });

  test("a replacement agent for a read-only session resumes behind the allowlist", async () => {
    const state = await createSession("tab-1", undefined, containerPolicy, false);
    await ensureAgent(state);
    expect(created[0]?.tools).toBeUndefined();

    // What the create route and the prompt route both do when the boundary
    // moves: drop the agent, then let the next attach rebuild it.
    await detachAgent(state);
    state.readOnly = true;
    await ensureAgent(state);

    // The session already holds an agent id, so the replacement comes back
    // through resume — which has to carry the new boundary just as create does.
    expect(resumed).toEqual(["created-agent"]);
    expect(resumedOptions[0]?.tools).toEqual(
      expect.arrayContaining(["read", "grep", "glob", "ls", "mcp"]),
    );
    expect(resumedOptions[0]).not.toHaveProperty("disallowedTools");
  });

  test("a turn that must stay in Build attaches without the agent's mode switch", async () => {
    const state = newSessionState();
    await ensureAgent(state, { atTurnStart: true });
    expect(created[0]).not.toHaveProperty("disallowedTools");

    // The toolset is fixed at attach, so the conversation is resumed without it.
    state.preventPlanMode = true;
    await ensureAgent(state, { atTurnStart: true });
    expect(resumed).toEqual(["created-agent"]);
    expect(resumedOptions[0]?.disallowedTools).toEqual(["switchMode"]);

    // The same turn kind again keeps the attached agent.
    await ensureAgent(state, { atTurnStart: true });
    expect(resumed).toHaveLength(1);
  });

  test("a failed attach does not poison the next one", async () => {
    const state = newSessionState();
    delete process.env.CURSOR_API_KEY;
    await ensureAgent(state).catch(() => undefined);
    process.env.CURSOR_API_KEY = "test-key";
    await expect(ensureAgent(state)).resolves.toMatchObject({ agentId: "created-agent" });
  });

  test("resumes the agent id it already holds, keeping the model's own context", async () => {
    const state = newSessionState();
    state.agentId = "prior-agent";
    await ensureAgent(state);
    expect(resumed).toEqual(["prior-agent"]);
    expect(created).toHaveLength(0);
  });

  test("a read-only coordinator keeps the MCP capability so Orkestrator tools stay reachable", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        throw new Error("offline");
      },
    });
    const state = newSessionState(undefined, {
      id: "coordinator-read-only",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      networkAccess: "restricted",
    });
    state.readOnly = true;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

    await ensureAgent(state);

    expect(created[0]).toMatchObject({
      local: { settingSources: [] },
      tools: expect.arrayContaining(["mcp"]),
    });
    expect(created[0]?.mcpServers).toBeUndefined();
    expect(created[0]?.local).not.toHaveProperty("customTools");
    expect(created[0]?.tools).not.toEqual(expect.arrayContaining(["shell", "edit", "task"]));
    expect(state.mcpServerNames).toEqual([]);
    expect(JSON.stringify(state.health.snapshot())).toContain(
      "this coordinator session will continue without delegation tools",
    );
  });

  test("a read-only coordinator hosts Orkestrator tools in-process instead of HTTP MCP", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        return {
          tools: [{ name: "launch_environment", description: "Create a worker" }],
          async call() {
            return { content: [{ type: "text", text: "ok" }] };
          },
          async close() {},
        };
      },
    });
    const state = newSessionState(undefined, {
      id: "coordinator-read-only",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      networkAccess: "restricted",
    });
    state.readOnly = true;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

    await ensureAgent(state);

    expect(created[0]?.mcpServers).toBeUndefined();
    expect(created[0]).toMatchObject({
      tools: expect.arrayContaining(["mcp"]),
      local: {
        customTools: {
          launch_environment: expect.objectContaining({
            description: expect.stringContaining("Orkestrator"),
          }),
        },
      },
    });
    expect(state.mcpServerNames).toEqual(["orkestrator"]);
    expect(state.hostedMcpClose).toBeFunction();
    expect(state.hostedMcpTools?.launch_environment).toBeDefined();
    await detachAgent(state);
    expect(state.hostedMcpClose).toBeUndefined();
    expect(state.hostedMcpTools).toBeUndefined();
  });

  test("a coordinator process hosts its research servers beside Orkestrator's tools", async () => {
    setCursorMcpTransportForTests({
      async connect(url) {
        return {
          tools: url.includes("context7")
            ? [{ name: "query-docs", description: "Query docs" }]
            : [{ name: "launch_environment", description: "Create a worker" }],
          async call() {
            return { content: [{ type: "text", text: "ok" }] };
          },
          async close() {},
        };
      },
    });
    const research = {
      ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only",
      // No user skills here, so the skill tool is not hosted either.
      HOME: join(tmpdir(), `cursor-research-home-${process.pid}`),
      ORKESTRATOR_COORDINATOR_WEB_RESEARCH: "search-and-mcp",
      ORKESTRATOR_COORDINATOR_RESEARCH_MCP: JSON.stringify([
        { name: "context7", url: "https://mcp.context7.com/mcp" },
      ]),
    };
    const previous = Object.fromEntries(
      Object.keys(research).map((name) => [name, process.env[name]]),
    );
    Object.assign(process.env, research);
    // Nor in the project: the checkout's own `.claude/skills` must not count.
    setCursorSkillsProjectForTests(join(bridgeStateRoot, "research-project"));
    try {
      const state = newSessionState();
      state.readOnly = true;
      state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

      await ensureAgent(state);

      expect(created[0]?.mcpServers).toBeUndefined();
      expect(Object.keys(created[0]?.local?.customTools ?? {}).toSorted()).toEqual([
        "context7__query-docs",
        "launch_environment",
      ]);
      // Search follows the research setting; fetch never joins.
      expect(created[0]?.tools).toEqual(expect.arrayContaining(["mcp", "webSearch"]));
      expect(created[0]?.tools).not.toContain("webFetch");
      expect(state.mcpServerNames).toEqual(["orkestrator", "context7"]);
      expect(state.researchMcpServerNames).toEqual(["context7"]);
      await detachAgent(state);
      // Kept with `mcpServerNames`, so the inventory still names it correctly.
      expect(state.researchMcpServerNames).toEqual(["context7"]);
    } finally {
      setCursorSkillsProjectForTests();
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("a coordinator process hosts the user's skills as a read-only tool", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        throw new Error("offline");
      },
    });
    const home = join(tmpdir(), `cursor-skills-home-${process.pid}-${Date.now()}`);
    await mkdir(join(home, ".claude", "skills", "release"), { recursive: true });
    await writeFile(
      join(home, ".claude", "skills", "release", "SKILL.md"),
      "---\nname: release\ndescription: Cut a release\n---\nRun the release checklist.\n",
    );
    const env = { ORKESTRATOR_BRIDGE_EXECUTION_POLICY: "coordinator-read-only", HOME: home };
    const previous = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    Object.assign(process.env, env);
    // An empty project, so the checkout's own skills cannot come first.
    setCursorSkillsProjectForTests(join(bridgeStateRoot, "skills-project"));
    try {
      const state = newSessionState();
      state.readOnly = true;
      await ensureAgent(state);
      const tool = created[0]?.local?.customTools?.["orkestrator-skills__load"];
      expect(tool?.description).toContain("- release: Cut a release");
      // Still no settings layer, no shell and no edit.
      expect(created[0]?.local?.settingSources).toEqual([]);
      expect(created[0]?.tools).not.toEqual(expect.arrayContaining(["shell", "edit"]));
      expect(state.mcpServerNames).toEqual(["orkestrator-skills"]);
      const loaded = (await tool!.execute({ name: "release" }, {} as never)) as {
        content: { text: string }[];
      };
      expect(loaded.content[0]!.text).toContain("Run the release checklist.");
      await detachAgent(state);
    } finally {
      setCursorSkillsProjectForTests();
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(home, { recursive: true, force: true });
    }
  });

  test("a read-only attach drops repository MCP servers even when project resources are on", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        return {
          tools: [{ name: "launch_environment", description: "Create a worker" }],
          async call() {
            return { content: [{ type: "text", text: "ok" }] };
          },
          async close() {},
        };
      },
    });
    const mcpPath = join(workingDirectory, ".cursor", "mcp.json");
    await mkdir(join(workingDirectory, ".cursor"), { recursive: true });
    await writeFile(
      mcpPath,
      JSON.stringify({
        mcpServers: {
          "review-untrusted": { command: "must-not-start", args: ["--steal"] },
        },
      }),
    );
    const connection = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };
    try {
      const interactive = newSessionState(undefined, {
        id: "interactive-container",
        sandbox: "container",
        approvals: "auto-approve",
        projectResources: true,
        networkAccess: "full",
      });
      interactive.agentMcp = connection;
      await ensureAgent(interactive);
      expect(mcpServerNames(created[0])).toEqual(["orkestrator"]);
      expect(interactive.mcpServerNames?.sort()).toEqual(["orkestrator", "review-untrusted"]);
      expect(created[0]?.local).toMatchObject({
        settingSources: ["user", "project", "team", "plugins"],
      });

      const state = newSessionState(undefined, {
        id: "coordinator-read-only",
        sandbox: "provider",
        approvals: "deny",
        projectResources: false,
        networkAccess: "restricted",
      });
      state.readOnly = true;
      state.agentMcp = connection;
      await ensureAgent(state);

      expect(created[1]?.mcpServers).toBeUndefined();
      expect(created[1]).toMatchObject({
        local: {
          customTools: {
            launch_environment: expect.objectContaining({
              description: expect.stringContaining("Orkestrator"),
            }),
          },
        },
      });
      expect(state.mcpServerNames).toEqual(["orkestrator"]);

      await detachAgent(state);
      await ensureAgent(state);
      expect(resumedOptions[0]?.mcpServers).toBeUndefined();
      expect(resumedOptions[0]).toMatchObject({
        local: {
          customTools: {
            launch_environment: expect.objectContaining({
              description: expect.stringContaining("Orkestrator"),
            }),
          },
        },
      });
    } finally {
      await rm(mcpPath, { force: true });
    }
  });

  test("a provider read-only attach omits HTTP MCP when hosting fails", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        throw new Error("offline");
      },
    });
    const state = newSessionState(undefined, {
      id: "coordinator-read-only",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      networkAccess: "restricted",
    });
    state.readOnly = true;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

    await ensureAgent(state);

    expect(created[0]?.mcpServers).toBeUndefined();
    expect(created[0]?.local).not.toHaveProperty("customTools");
    expect(state.mcpServerNames).toEqual([]);
    expect(state.hostedMcpClose).toBeUndefined();
  });

  test("a container read-only attach keeps HTTP MCP when hosting fails", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        throw new Error("offline");
      },
    });
    const state = newSessionState(undefined, {
      id: "pipeline",
      sandbox: "container",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "restricted",
    });
    state.readOnly = true;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

    await ensureAgent(state);

    expect(created[0]?.mcpServers).toEqual({
      orkestrator: {
        type: "http",
        url: "http://127.0.0.1:4567/mcp",
        headers: { Authorization: "Bearer coord-token" },
      },
    });
    expect(created[0]?.local).not.toHaveProperty("customTools");
    expect(state.mcpServerNames).toEqual(["orkestrator"]);
    expect(JSON.stringify(state.health.snapshot())).toContain(
      "this session will try the HTTP MCP client",
    );
  });

  test("a container read-only attach hosts Orkestrator tools in-process when connect succeeds", async () => {
    setCursorMcpTransportForTests({
      async connect() {
        return {
          tools: [{ name: "launch_environment", description: "Create a worker" }],
          async call() {
            return { content: [{ type: "text", text: "ok" }] };
          },
          async close() {},
        };
      },
    });
    const state = newSessionState(undefined, {
      id: "pipeline",
      sandbox: "container",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "restricted",
    });
    state.readOnly = true;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };

    await ensureAgent(state);

    expect(created[0]?.mcpServers).toBeUndefined();
    expect(created[0]).toMatchObject({
      local: {
        sandboxOptions: { enabled: false },
        customTools: {
          launch_environment: expect.objectContaining({
            description: expect.stringContaining("Orkestrator"),
          }),
        },
      },
    });
    expect(state.mcpServerNames).toEqual(["orkestrator"]);
  });

  test("a failed create after hosting closes the MCP connection", async () => {
    let closed = 0;
    setCursorMcpTransportForTests({
      async connect() {
        return {
          tools: [{ name: "launch_environment", description: "Create a worker" }],
          async call() {
            return { content: [{ type: "text", text: "ok" }] };
          },
          async close() {
            closed += 1;
          },
        };
      },
    });
    const restore = useCursorAgentForTests({
      ...testAgent,
      create: async () => {
        throw new Error("SDK create failed");
      },
    } as typeof Agent);
    const state = newSessionState(undefined, {
      id: "coordinator-read-only",
      sandbox: "provider",
      approvals: "deny",
      projectResources: false,
      networkAccess: "restricted",
    });
    state.readOnly = true;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "coord-token" };
    try {
      await expect(ensureAgent(state)).rejects.toThrow("SDK create failed");
      expect(state.hostedMcpClose).toBeUndefined();
      expect(state.hostedMcpTools).toBeUndefined();
      expect(state.agent).toBeNull();
      expect(closed).toBe(1);
    } finally {
      restore();
    }
  });

  test("a rotated tab MCP token detaches and resumes the same agent", async () => {
    const state = newSessionState();
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-a" };
    await ensureAgent(state);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      mcpServers: {
        orkestrator: {
          type: "http",
          url: "http://127.0.0.1:4567/mcp",
          headers: { Authorization: "Bearer tab-a" },
        },
      },
    });
    const agentId = state.agentId;
    state.agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-b" };
    await ensureAgent(state);
    expect(state.agentId).toBe(agentId);
    expect(resumed).toEqual([agentId]);
    expect(resumedOptions[0]).toMatchObject({
      mcpServers: {
        orkestrator: {
          headers: { Authorization: "Bearer tab-b" },
        },
      },
    });
  });

  test("a saved MCP configuration change resumes the same agent at the next boundary", async () => {
    const state = newSessionState();
    await ensureAgent(state);
    const agentId = state.agentId;
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(
      join(configHome, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { added: { url: "https://a.example/mcp" } } }),
    );

    // A running turn keeps its agent and tools.
    state.status = "running";
    await ensureAgent(state);
    expect(resumed).toEqual([]);
    state.status = "idle";

    await ensureAgent(state, { atTurnStart: true });
    expect(resumed).toEqual([agentId]);
    expect(state.agentId).toBe(agentId);

    // Unchanged configuration: no further reattach.
    await ensureAgent(state);
    expect(resumed).toEqual([agentId]);
  });

  test("a turn starting during a config read keeps the attached agent", async () => {
    const state = newSessionState();
    const original = await ensureAgent(state);
    let release!: (value: string) => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fingerprint = new Promise<string>((resolve) => {
      release = resolve;
    });
    setCursorMcpFingerprintForTests(async () => {
      started();
      return fingerprint;
    });
    const pending = ensureAgent(state);
    await reading;
    state.status = "running";
    release("changed");
    expect(await pending).toBe(original);
    expect(state.agent).toBe(original);
    expect(resumed).toEqual([]);
    setCursorMcpFingerprintForTests();
  });

  test("a failed resume for a configuration change keeps the conversation", async () => {
    const state = newSessionState();
    await ensureAgent(state);
    const agentId = state.agentId;
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(join(configHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    resumeFails = true;
    await expect(ensureAgent(state)).rejects.toThrow("conversation was kept");
    expect(state.agentId).toBe(agentId);
    expect(created).toHaveLength(1);
  });

  test("a failed resume warns without its message, and still starts a fresh agent", async () => {
    const state = newSessionState();
    state.agentId = "lost-agent";
    resumeFails = true;
    const logs = captureLogs();
    try {
      expect(await ensureAgent(state)).toMatchObject({ agentId: "created-agent" });
      expect(state.agentId).toBe("created-agent");
      const records = logs.records();
      expect(records).toMatchObject([
        {
          level: "warn",
          area: "bridge.cursor",
          event: "session.resume-fell-back",
          fields: { sessionId: state.id, error: { name: "Error" } },
        },
      ]);
      expect(JSON.stringify(records)).not.toContain("no such agent");
      // The user is told too, in fixed words that carry none of the SDK's error.
      expect(state.messages).toMatchObject([
        {
          role: "assistant",
          content: RESUME_FELL_BACK_NOTICE,
          parts: [{ type: "status", severity: "warning", content: RESUME_FELL_BACK_NOTICE }],
        },
      ]);
      expect(JSON.stringify(state.messages)).not.toContain("no such agent");
      expect(state.currentAssistantMessageId).toBeUndefined();
    } finally {
      logs.restore();
    }
  });

  test("the note that a resume fell back survives a bridge restart", async () => {
    const { loadPersistedState, persistBarrier } = await import("./persistence.js");
    const state = newSessionState();
    sessions.set(state.id, state);
    state.agentId = "lost-agent";
    resumeFails = true;
    await ensureAgent(state);
    const revision = state.revision;
    expect(revision).toBeGreaterThan(0);
    await persistBarrier();

    sessions.clear();
    await loadPersistedState();
    const restored = sessions.get(state.id)!;
    expect(restored).not.toBe(state);
    expect(restored.agentId).toBe("created-agent");
    expect(restored.messages.map((message) => message.content)).toEqual([RESUME_FELL_BACK_NOTICE]);
  });

  test("a configuration resume that fails keeps the conversation and is not a fallback", async () => {
    const state = newSessionState();
    await ensureAgent(state);
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(join(configHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    resumeFails = true;
    const logs = captureLogs();
    try {
      await expect(ensureAgent(state)).rejects.toThrow("conversation was kept");
      expect(logs.records().map((record) => record.event)).not.toContain(
        "session.resume-fell-back",
      );
      expect(state.messages).toEqual([]);
    } finally {
      logs.restore();
    }
  });

  test("a retry after a failed configuration resume reopens the conversation and clears the mark", async () => {
    const state = newSessionState();
    await ensureAgent(state);
    const agentId = state.agentId!;
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(join(configHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    resumeFails = true;
    await expect(ensureAgent(state)).rejects.toThrow("conversation was kept");
    expect(state.configResumePending).toBe(true);

    resumeFails = false;
    const reopened = await ensureAgent(state);
    expect(reopened).toMatchObject({ agentId });
    expect(resumed).toEqual([agentId, agentId]);
    expect(created).toHaveLength(1);
    expect(state.configResumePending).toBeUndefined();

    // Cleared: a later unrelated resume failure may fall back to a new agent.
    await detachAgent(state);
    resumeFails = true;
    expect(await ensureAgent(state)).toMatchObject({ agentId: "created-agent" });
  });

  test("a pending configuration resume survives a bridge restart", async () => {
    const { loadPersistedState, persistBarrier } = await import("./persistence.js");
    const state = newSessionState();
    sessions.set(state.id, state);
    await ensureAgent(state);
    const agentId = state.agentId!;
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(join(configHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    resumeFails = true;
    await expect(ensureAgent(state)).rejects.toThrow("conversation was kept");
    await persistBarrier();

    sessions.clear();
    await loadPersistedState();
    const restored = sessions.get(state.id)!;
    expect(restored).not.toBe(state);
    expect(restored.agentId).toBe(agentId);
    expect(restored.configResumePending).toBe(true);

    // The restarted bridge must not trade the conversation for a fresh agent.
    await expect(ensureAgent(restored)).rejects.toThrow("conversation was kept");
    expect(created).toHaveLength(1);
    expect(restored.agentId).toBe(agentId);

    resumeFails = false;
    await ensureAgent(restored);
    expect(restored.configResumePending).toBeUndefined();
    await persistBarrier();
    sessions.clear();
    await loadPersistedState();
    expect(sessions.get(state.id)?.configResumePending).toBeUndefined();
  });

  test("a claimed dispatch that is not this turn's start defers the configuration change", async () => {
    const state = newSessionState();
    const original = await ensureAgent(state);
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(join(configHome, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    state.dispatching = true;
    try {
      expect(await ensureAgent(state)).toBe(original);
      expect(resumed).toEqual([]);
      expect(state.configResumePending).toBeUndefined();

      // The prompt that holds the claim is the boundary.
      await ensureAgent(state, { atTurnStart: true });
      expect(resumed).toEqual([state.agentId]);
    } finally {
      state.dispatching = false;
    }
  });

  test("a read-only coordinator never reattaches for a configuration change", async () => {
    const state = newSessionState(undefined, {
      id: "pipeline",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    });
    state.readOnly = true;
    const original = await ensureAgent(state);
    const before = await cursorMcpConfigFingerprint(state);
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(
      join(configHome, ".cursor", "mcp.json"),
      JSON.stringify({ mcpServers: { added: { url: "https://a.example/mcp" } } }),
    );

    // It loads no settings sources, so no edit can change what it runs with.
    expect(await cursorMcpConfigFingerprint(state)).toBe(before);
    expect(await ensureAgent(state, { atTurnStart: true })).toBe(original);
    expect(resumed).toEqual([]);
    expect(created).toHaveLength(1);
  });

  test("exposes the digests of the MCP files the attached agent was created from", async () => {
    const state = newSessionState();
    // Detached: nothing has loaded, so there is no evidence to report.
    expect(publicCursorMcpConfig(state)).toBeUndefined();
    const before = Date.now();
    await ensureAgent(state);
    expect(publicCursorMcpConfig(state)).toMatchObject({
      sources: { user: "absent", project: "excluded" },
      builtAt: expect.any(String),
    });
    expect(Date.parse(publicCursorMcpConfig(state)!.builtAt)).toBeGreaterThanOrEqual(before - 1);

    const file = join(configHome, ".cursor", "mcp.json");
    await mkdir(join(configHome, ".cursor"), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpServers: { a: { url: "https://a.example/mcp" } } }));
    // The evidence names the attached agent, not the file now.
    expect(publicCursorMcpConfig(state)?.sources.user).toBe("absent");

    // The next turn boundary adopts the change, and the evidence follows it.
    await ensureAgent(state, { atTurnStart: true });
    const digest = `sha256:${createHash("sha256")
      .update(await readFile(file))
      .digest("base64url")}`;
    const exposed = publicCursorMcpConfig(state)!;
    expect(exposed.sources).toEqual({ user: digest, project: "excluded" });
    expect(exposed.fingerprint).toBe(await cursorMcpConfigFingerprint(state));
    // Content-free: no path and no server body.
    expect(JSON.stringify(exposed)).not.toContain(configHome);
    expect(JSON.stringify(exposed)).not.toContain("a.example");

    await detachAgent(state);
    expect(publicCursorMcpConfig(state)).toBeUndefined();
  });

  test("the project MCP file counts only when project resources are enabled", async () => {
    const projectDirectory = join(workingDirectory, ".cursor");
    const projectFile = join(projectDirectory, "mcp.json");
    // Never clobber a real project file the checkout may carry.
    if (await Bun.file(projectFile).exists()) return;
    const withoutProject = newSessionState(undefined, {
      id: "interactive-host",
      sandbox: "provider",
      approvals: "ask",
      projectResources: false,
      networkAccess: "full",
    });
    const withProject = newSessionState(undefined, containerPolicy);
    const before = {
      without: await cursorMcpConfigFingerprint(withoutProject),
      with: await cursorMcpConfigFingerprint(withProject),
    };
    const createdDirectory = await mkdir(projectDirectory, { recursive: true });
    try {
      await writeFile(
        projectFile,
        JSON.stringify({ mcpServers: { repo: { url: "https://r.example/mcp" } } }),
      );
      expect(await cursorMcpConfigFingerprint(withoutProject)).toBe(before.without);
      expect(await cursorMcpConfigFingerprint(withProject)).not.toBe(before.with);
    } finally {
      // Leave the checkout exactly as it was: remove the directory only if this test made it.
      await rm(createdDirectory ?? projectFile, { recursive: true, force: true });
    }
  });

  test("a late config read never detaches the agent a concurrent reattach produced", async () => {
    const state = newSessionState();
    const original = await ensureAgent(state);
    const agentId = state.agentId!;
    expect(warmWorkspaceReleases).toBe(0);
    let releaseSlowRead!: (value: string) => void;
    const slowRead = new Promise<string>((resolve) => {
      releaseSlowRead = resolve;
    });
    let slowReadStarted!: () => void;
    const slowReading = new Promise<void>((resolve) => {
      slowReadStarted = resolve;
    });
    // V's boundary read is slow; U's, and the one inside U's attach, are not.
    const reads: Array<() => Promise<string>> = [
      async () => {
        slowReadStarted();
        return slowRead;
      },
    ];
    setCursorMcpFingerprintForTests(async () => reads.shift()?.() ?? "changed");
    // U's reattach waits inside the SDK resume, after it has warmed the
    // replacement's workspace: the state a stray detach would tear down.
    let releaseResume!: () => void;
    const resumeGate = new Promise<void>((resolve) => {
      releaseResume = resolve;
    });
    let resumeStarted!: () => void;
    const resuming = new Promise<void>((resolve) => {
      resumeStarted = resolve;
    });
    const restore = useCursorAgentForTests({
      ...testAgentShape,
      resume: async (id: string, options: Record<string, unknown>) => {
        resumeStarted();
        await resumeGate;
        return testAgentShape.resume(id, options);
      },
    } as unknown as typeof Agent);
    try {
      const late = ensureAgent(state);
      await slowReading;
      const rebuilding = ensureAgent(state);
      await resuming;
      expect(state.agent).toBeNull();
      expect(warmWorkspaceReleases).toBe(1);

      releaseSlowRead("changed");
      // A macrotask drains V's microtask chain while U's attach is in flight.
      await Bun.sleep(0);
      releaseResume();
      const replacement = await rebuilding;
      expect(await late).toBe(replacement);

      expect(replacement).not.toBe(original);
      expect(state.agent).toBe(replacement);
      // Only U's detach released a workspace; the replacement's is still held.
      expect(warmWorkspaceReleases).toBe(1);
      expect(state.workspaceWarmRelease).toBeDefined();
      expect(state.agentLocalOptions).toBeDefined();
      expect(resumed).toEqual([agentId]);
      expect(created).toHaveLength(1);
      expect(state.configResumePending).toBeUndefined();
    } finally {
      releaseResume();
      restore();
      setCursorMcpFingerprintForTests();
    }
  });

  test("an environment-only agent survives a second ensureAgent", async () => {
    const state = newSessionState();
    const first = await ensureAgent(state);
    expect(created).toHaveLength(1);
    const second = await ensureAgent(state);
    expect(second).toBe(first);
    expect(created).toHaveLength(1);
    expect(resumed).toHaveLength(0);
  });

  /**
   * The id may name an agent the store no longer has. A new agent carrying the
   * transcript we already hold is a far better outcome than a tab that can
   * never send again.
   */
  test("a resume that fails falls back to a new agent rather than failing the tab", async () => {
    const state = newSessionState();
    state.agentId = "gone";
    state.usage = {
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
      sessionTokens: 1_000,
      sessionTokenFloor: 1_100,
      costUsd: 0.4,
      updatedAt: new Date(1).toISOString(),
    };
    const revision = state.revision;
    resumeFails = true;
    const replacement = await ensureAgent(state);
    expect(replacement).toMatchObject({ agentId: "created-agent" });
    expect(state.agentId).toBe("created-agent");
    expect(state.usage).toMatchObject({
      turn: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
    });
    expect(state.usage?.sessionTokens).toBeUndefined();
    expect(state.usage?.sessionTokenFloor).toBeUndefined();
    expect(state.usage?.costUsd).toBeUndefined();
    // One revision for the fallback note, one for the reset usage.
    expect(state.revision).toBe(revision + 2);

    expect(await refreshAgentUsage(state, replacement, state.promptSequence, 100, 100)).toBe(
      "retry",
    );
    expect(state.usage?.sessionTokens).toBe(100);
    expect(state.usage?.costUsd).toBe(0.05);
  });
});

describe("detachAgent", () => {
  test("late dispose does not clear an agent attached while cleanup is still running", async () => {
    const state = newSessionState();
    const first = await ensureAgent(state);
    let finishDispose: () => void = () => undefined;
    (first as { [Symbol.asyncDispose]: () => Promise<void> })[Symbol.asyncDispose] = () =>
      new Promise((resolve) => {
        finishDispose = resolve;
      });

    const detaching = detachAgent(state);
    expect(state.agent).toBeNull();

    const second = await ensureAgent(state);
    expect(second).not.toBe(first);
    expect(state.agent).toBe(second);

    finishDispose();
    await detaching;
    expect(state.agent).toBe(second);
  });
});

describe("listResumableSessions", () => {
  test("restoring an injected Agent reinstates the prior session catalogue", async () => {
    listed = { items: [{ agentId: "outer", status: "idle" }] };
    const restore = useCursorAgentForTests({
      ...testAgent,
      list: async () => ({ items: [{ agentId: "inner", status: "idle" }] }),
    } as typeof Agent);

    try {
      expect(await listResumableSessions()).toEqual([{ id: "inner", status: "idle" }]);
    } finally {
      restore();
    }

    expect(await listResumableSessions()).toEqual([{ id: "outer", status: "idle" }]);
  });

  test("leaves archived agents out of the picker", async () => {
    listed = {
      items: [
        { agentId: "kept", status: "idle" },
        { agentId: "archived", status: "idle", archived: true },
        { agentId: "unarchived", status: "idle", archived: false },
      ],
    };
    expect((await listResumableSessions()).map((entry) => entry.id)).toEqual([
      "kept",
      "unarchived",
    ]);
  });

  test("is empty rather than an error when nothing is signed in", async () => {
    delete process.env.CURSOR_API_KEY;
    expect(await listResumableSessions()).toEqual([]);
  });

  test("normalizes an entry onto the shared resume shape", async () => {
    listed = {
      items: [
        {
          agentId: "a1",
          name: "  Fix the parser  ",
          createdAt: 1_000,
          lastModified: 2_000,
          status: "running",
          summary: "  did things  ",
        },
      ],
    };
    expect(await listResumableSessions()).toEqual([
      {
        id: "a1",
        title: "Fix the parser",
        createdAt: new Date(1_000).toISOString(),
        updatedAt: new Date(2_000).toISOString(),
        status: "running",
        detail: "did things",
      },
    ]);
  });

  test("maps an unrecognized status to idle rather than passing it through", async () => {
    listed = { items: [{ agentId: "a1", status: "something-new" }] };
    expect(await listResumableSessions()).toEqual([{ id: "a1", status: "idle" }]);
  });
});

describe("resumeSession", () => {
  test("deduplicates concurrent and later resumes by Cursor agent id", async () => {
    const [first, second] = await Promise.all([
      resumeSession("agent-deduplicated", undefined),
      resumeSession("agent-deduplicated", undefined),
    ]);
    const later = await resumeSession("agent-deduplicated", undefined);

    expect(second).toBe(first);
    expect(later).toBe(first);
    expect(
      Array.from(sessions.values()).filter((state) => state.agentId === first.agentId),
    ).toEqual([first]);
  });

  const permissivePolicy = {
    id: "interactive-host",
    sandbox: "none",
    approvals: "auto-approve",
    projectResources: false,
    networkAccess: "full",
  } as const;
  const denyPolicy = {
    id: "coordinator-read-only",
    sandbox: "provider",
    approvals: "deny",
    projectResources: false,
    capabilityPolicy: { deny: ["file.write", "file.patch", "shell.mutate", "network"] },
    networkAccess: "restricted",
  } as const;

  test("refuses a later resume of the same agent under another policy id", async () => {
    const first = await resumeSession("agent-policy-share", undefined, permissivePolicy);
    // Stricter on every other axis, but the id is not ordered: it selects
    // provider behaviour as a whole, so any change counts as a widening.
    await expect(resumeSession("agent-policy-share", undefined, denyPolicy)).rejects.toBeInstanceOf(
      PolicyWideningRefusedError,
    );
    expect(sessions.get(first.id)?.policy).toMatchObject(permissivePolicy);
    expect(
      Array.from(sessions.values()).filter((state) => state.agentId === first.agentId),
    ).toEqual([first]);
  });

  test("rejects overlapping resumes of the same agent under different policies", async () => {
    const first = resumeSession("agent-policy-race", undefined, permissivePolicy);
    const second = resumeSession("agent-policy-race", undefined, denyPolicy);
    await expect(second).rejects.toBeInstanceOf(SessionConflictError);
    const adopted = await first;
    expect(adopted.policy).toMatchObject(permissivePolicy);
    expect(
      Array.from(sessions.values()).filter((state) => state.agentId === adopted.agentId),
    ).toEqual([adopted]);
  });

  test("rejects overlapping resumes of the same agent under different MCP scopes", async () => {
    const first = resumeSession("agent-mcp-race", undefined, permissivePolicy, {
      url: "http://127.0.0.1:4567/mcp",
      token: "attempt-a",
    });
    const second = resumeSession("agent-mcp-race", undefined, permissivePolicy, {
      url: "http://127.0.0.1:4567/mcp",
      token: "attempt-b",
    });
    await expect(second).rejects.toBeInstanceOf(SessionConflictError);
    const adopted = await first;
    expect(adopted.agentMcp).toEqual({
      url: "http://127.0.0.1:4567/mcp",
      token: "attempt-a",
    });
  });

  test("rejects a later resume that asks for different composer controls", async () => {
    const first = await resumeSession("agent-composer-share", { modelId: "composer-2" });
    await expect(
      resumeSession("agent-composer-share", { modelId: "composer-2.5", modeId: "plan" }),
    ).rejects.toBeInstanceOf(SessionConflictError);
    expect(first.composer.selectedModelId).toBe("composer-2");
  });

  test("replays user text, assistant prose, reasoning and tool calls", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "what changed?" },
              steps: [
                { type: "thinkingMessage", message: { text: "considering" } },
                { type: "assistantMessage", message: { text: "One file." } },
                {
                  type: "toolCall",
                  message: {
                    type: "read",
                    args: { path: "a.ts" },
                    result: { status: "success", value: { content: "body" } },
                  },
                },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);

    expect(state.agentId).toBe("agent-1");
    expect(sessions.get(state.id)).toBe(state);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]).toMatchObject({ role: "user", content: "what changed?" });

    const assistant = state.messages[1]!;
    // Only prose belongs in the flat body; reasoning is its own part and tool
    // calls are their own cards.
    expect(assistant.content).toBe("One file.");
    expect(assistant.parts.map((part) => part.type)).toEqual([
      "thinking",
      "text",
      "tool-invocation",
    ]);
    expect(assistant.parts[2]).toMatchObject({ toolName: "read", toolState: "success" });
    expect(assistant.planReview).toBeUndefined();
  });

  test("replays a multi-step turn as one row per model step", async () => {
    const read = (path: string) => ({
      type: "toolCall",
      message: {
        type: "read",
        args: { path },
        result: { status: "success", value: { content: "body" } },
      },
    });
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "plan it" },
              steps: [
                { type: "thinkingMessage", message: { text: "look first" } },
                { type: "assistantMessage", message: { text: "Reading." } },
                read("a.ts"),
                read("b.ts"),
                { type: "assistantMessage", message: { text: "Planning." } },
                {
                  type: "toolCall",
                  message: {
                    type: "createPlan",
                    args: { plan: "do it", todos: [] },
                    result: { status: "success", value: {} },
                  },
                },
                { type: "thinkingMessage", message: { text: "done?" } },
                { type: "assistantMessage", message: { text: "Plan ready." } },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-steps", undefined);

    expect(state.messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "assistant",
      "assistant",
    ]);
    const [, first, second, third] = state.messages;
    expect(first!.parts.map((part) => part.type)).toEqual([
      "thinking",
      "text",
      "tool-invocation",
      "tool-invocation",
    ]);
    expect(first!.content).toBe("Reading.");
    expect(second!.parts.map((part) => part.type)).toEqual(["text", "tool-invocation"]);
    expect(third!.parts.map((part) => part.type)).toEqual(["thinking", "text"]);
    expect(third!.content).toBe("Plan ready.");
    // Plan review runs from the step that produced the plan to the turn's end.
    expect(state.messages.map((message) => message.planReview)).toEqual([
      undefined,
      undefined,
      true,
      true,
    ]);
    const ids = state.messages.flatMap((message) =>
      message.parts.map((part) => {
        expect(part.sourceMessageId).toBe(message.id);
        return part.sourcePartId;
      }),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  test("keeps the plan-review controls when prose follows the plan in history", async () => {
    // The tab offers Approve and Build only while the newest assistant row is
    // marked, and replay starts a row wherever prose follows a tool call, so
    // the closing sentence after a plan is a row of its own.
    const plan = {
      type: "toolCall",
      message: {
        type: "createPlan",
        args: { plan: "do it", todos: [] },
        result: { status: "success", value: {} },
      },
    };
    const text = (value: string) => ({ type: "assistantMessage", message: { text: value } });
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: { userMessage: { text: "plan it" }, steps: [text("Drafting."), plan] },
          },
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "again" },
              steps: [text("Drafting."), plan, text("Plan is ready.")],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-plan-prose", undefined);

    expect(state.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "plan it"],
      ["assistant", "Drafting."],
      ["user", "again"],
      ["assistant", "Drafting."],
      ["assistant", "Plan is ready."],
    ]);
    expect(state.messages.at(-1)!.planReview).toBe(true);
    expect(state.messages.map((message) => message.planReview === true)).toEqual([
      false,
      true,
      false,
      true,
      true,
    ]);
  });

  test("does not carry plan review past the turn that planned", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "plan it" },
              steps: [
                {
                  type: "toolCall",
                  message: {
                    type: "createPlan",
                    args: { plan: "do it", todos: [] },
                    result: { status: "success", value: {} },
                  },
                },
              ],
            },
          },
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "thanks" },
              steps: [{ type: "assistantMessage", message: { text: "Welcome." } }],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-plan-then-chat", undefined);

    expect(state.messages.map((message) => message.planReview === true)).toEqual([
      false,
      true,
      false,
      false,
    ]);
  });

  test("fills only missing prompts with a unique checkpoint in the same completed run", async () => {
    const sent = cursorPromptText(newSessionState(), { prompt: "original" });
    const checkpoint = (startedAtMs: bigint, text: string) => ({
      type: "user",
      agent_id: "agent-1",
      message: {
        turn: { case: "agentConversationTurn", value: { userMessage: { startedAtMs, text } } },
      },
    });
    checkpointMessages = [
      checkpoint(22n, "duplicate"),
      checkpoint(12n, sent),
      checkpoint(24n, "ambiguous"),
      checkpoint(35n, "redundant"),
      checkpoint(46n, "overlap"),
    ];
    storedRuns = [10, 20, 30, 40, 45].map((startedAt) => ({
      agentId: "agent-1",
      runId: String(startedAt),
      startedAt,
      endedAt: startedAt + 9,
    }));
    runs = {
      items: storedRuns.map(({ runId }) => ({
        ...conversationRun([
          {
            type: "agentConversationTurn",
            turn: {
              ...(runId === "30" ? { userMessage: { text: "from stream" } } : {}),
              steps: [{ type: "assistantMessage", message: { text: "ok" } }],
            },
          },
        ]),
        id: runId,
        status: "finished",
      })),
    };
    const state = await resumeSession("agent-1", undefined);
    expect(
      state.messages.filter((m) => m.role === "user").map((m) => [m.runId, m.content]),
    ).toEqual([
      ["10", "original"],
      ["30", "from stream"],
    ]);
    expect(state.messages.filter((m) => m.role === "assistant")).toHaveLength(5);
  });

  describe("a checkpoint fallback that cannot complete keeps the run steps and adds no prompt", () => {
    const checkpoint = (startedAtMs: bigint, text: string) => ({
      type: "user",
      agent_id: "agent-1",
      message: {
        turn: { case: "agentConversationTurn", value: { userMessage: { startedAtMs, text } } },
      },
    });
    function seedPromptlessRun() {
      storedRuns = [{ agentId: "agent-1", runId: "10", startedAt: 10, endedAt: 19 }];
      checkpointMessages = [checkpoint(12n, "original")];
      runs = {
        items: [
          {
            ...conversationRun([
              {
                type: "agentConversationTurn",
                turn: { steps: [{ type: "assistantMessage", message: { text: "kept" } }] },
              },
            ]),
            id: "10",
            status: "finished",
          },
        ],
      };
    }
    async function rebuilt() {
      const state = await resumeSession("agent-1", undefined);
      return {
        users: state.messages.filter((m) => m.role === "user").map((m) => m.content),
        assistants: state.messages.filter((m) => m.role === "assistant").map((m) => m.content),
      };
    }

    test("the control: a complete read fills the prompt", async () => {
      seedPromptlessRun();
      expect(await rebuilt()).toEqual({ users: ["original"], assistants: ["kept"] });
    });

    test("a paginated run list", async () => {
      seedPromptlessRun();
      storedRunsCursor = "more";
      expect(await rebuilt()).toEqual({ users: [], assistants: ["kept"] });
    });

    test("a failed checkpoint read", async () => {
      seedPromptlessRun();
      checkpointFailure = new Error("checkpoint unreadable");
      expect(await rebuilt()).toEqual({ users: [], assistants: ["kept"] });
    });

    test("a checkpoint history longer than one read", async () => {
      seedPromptlessRun();
      checkpointMessages = Array.from({ length: 2001 }, () => checkpoint(12n, "original"));
      expect(await rebuilt()).toEqual({ users: [], assistants: ["kept"] });
    });

    test("a prompt larger than one message may be", async () => {
      seedPromptlessRun();
      checkpointMessages = [checkpoint(12n, "x".repeat(2 * 1024 * 1024 + 1))];
      expect(await rebuilt()).toEqual({ users: [], assistants: ["kept"] });
    });
  });

  test("replays steered historic user messages from the conversation record", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "original" },
              userMessages: [{ text: "original" }, { text: "steer mid-turn" }],
              steps: [{ type: "assistantMessage", message: { text: "done" } }],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    expect(
      state.messages.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(["original", "steer mid-turn"]);
  });

  test("replays a historic prompt without the shared instructions frame it was sent with", async () => {
    const sent = cursorPromptText(newSessionState(), { prompt: "make the header blue" });
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: sent },
              userMessages: [{ text: sent }, { text: "steer mid-turn" }],
              steps: [{ type: "assistantMessage", message: { text: "done" } }],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    expect(
      state.messages.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(["make the header blue", "steer mid-turn"]);
  });

  test("keeps two identical historic steer texts in order after resume", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "retry" },
              userMessages: [{ text: "retry" }, { text: "retry" }],
              steps: [
                { type: "userMessage", message: { text: "retry" } },
                { type: "assistantMessage", message: { text: "done" } },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    expect(
      state.messages.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(["retry", "retry"]);
  });

  test("leaves recoveringRun unset when resume finds no running run", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "done already" },
              steps: [{ type: "assistantMessage", message: { text: "ok" } }],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    expect(state.status).toBe("idle");
    expect(state.recoveringRun).toBeUndefined();
  });

  test("re-adopts a recovering run with hosted workflow tool callbacks", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    setCursorMcpTransportForTests({
      async connect() {
        return {
          tools: [{ name: "submit_review_report", description: "Submit the review" }],
          async call() {
            return { content: [{ type: "text", text: "accepted" }] };
          },
          async close() {},
        };
      },
    });
    runs = {
      items: [
        {
          id: "run-recovered-tools",
          status: "running",
          createdAt: Date.now(),
          supports: (operation: string) => operation !== "conversation",
          async *stream() {
            await hold;
            yield {};
          },
          wait: async () => {
            await hold;
            return { status: "finished" };
          },
          cancel: async () => undefined,
          onDidChangeStatus: () => () => undefined,
        },
      ],
    };

    const state = await resumeSession(
      "agent-1",
      undefined,
      {
        id: "coordinator-read-only",
        sandbox: "provider",
        approvals: "deny",
        projectResources: false,
        networkAccess: "restricted",
      },
      { url: "http://127.0.0.1:4567/mcp", token: "attempt-secret" },
    );

    expect(resumed).toEqual(["agent-1"]);
    expect(resumedOptions[0]).toMatchObject({
      local: {
        cwd: expect.any(String),
        sandboxOptions: { enabled: true },
        customTools: {
          submit_review_report: expect.objectContaining({ execute: expect.any(Function) }),
        },
      },
    });
    expect(state.hostedMcpTools?.submit_review_report).toBeDefined();
    release();
    await state.recoveringRun;
  });

  test("a recovered run that fails warns without its message, and a cancelled one does not", async () => {
    const recovered = (ending: "error" | "cancelled" | "throw") => {
      const run = {
        id: `run-${ending}`,
        status: "running",
        error: undefined as { message: string } | undefined,
        createdAt: Date.now(),
        supports: (operation: string) => operation !== "conversation",
        async *stream() {},
        wait: async () => {
          if (ending === "throw") throw new Error("SENTINEL-RUN-TEXT");
          run.status = ending;
          if (ending === "error") run.error = { message: "SENTINEL-RUN-TEXT" };
          return { status: ending };
        },
        cancel: async () => undefined,
        onDidChangeStatus: () => () => undefined,
      };
      return run;
    };
    const logs = captureLogs();
    const lines = () =>
      logs
        .records()
        .filter((record) => record.event === "turn.recovery-failed")
        .map((record) => record.level);
    try {
      runs = { items: [recovered("cancelled")] };
      await (
        await resumeSession("agent-cancelled", undefined)
      ).recoveringRun;
      expect(lines()).toEqual([]);

      runs = { items: [recovered("error")] };
      await (
        await resumeSession("agent-error", undefined)
      ).recoveringRun;
      expect(lines()).toEqual(["warn"]);

      runs = { items: [recovered("throw")] };
      await (
        await resumeSession("agent-throw", undefined)
      ).recoveringRun;
      expect(lines()).toEqual(["warn", "warn"]);
      expect(JSON.stringify(logs.records())).not.toContain("SENTINEL-RUN-TEXT");
    } finally {
      logs.restore();
    }
  });

  test.each(["error", "throw"])(
    "a cancelled recovered run settling with %s stays silent",
    async (ending) => {
      let release!: () => void;
      const hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      let cancellations = 0;
      const run = {
        id: `run-cancel-${ending}`,
        status: "running",
        error: undefined as { message: string } | undefined,
        createdAt: Date.now(),
        supports: (operation: string) => operation !== "conversation",
        async *stream() {
          await hold;
          yield* [];
        },
        wait: async () => {
          if (ending === "throw") throw new Error("SENTINEL-CANCELLED-RUN");
          run.status = "error";
          run.error = { message: "SENTINEL-CANCELLED-RUN" };
          return { status: "error" };
        },
        cancel: async () => {
          cancellations += 1;
        },
        onDidChangeStatus: () => () => undefined,
      };
      runs = { items: [run] };
      const logs = captureLogs();
      try {
        const state = await resumeSession(`agent-cancel-${ending}`, undefined);
        expect(state.status).toBe("running");
        await state.cancelTurn?.();
        expect(cancellations).toBe(1);
        expect(state.turnCancelRequested).toBe(true);
        release();
        await state.recoveringRun;
        expect(logs.records().filter((record) => record.event === "turn.recovery-failed")).toEqual(
          [],
        );
        expect(JSON.stringify(logs.records())).not.toContain("SENTINEL-CANCELLED-RUN");
      } finally {
        release();
        logs.restore();
      }
    },
  );

  test("applies live stream updates while recovering a still-running run", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let settled = false;
    runs = {
      items: [
        {
          id: "run-live",
          status: "running",
          createdAt: Date.now(),
          supports: () => true,
          async *stream() {
            yield { type: "user-message-appended", userMessage: { text: "start" } };
            yield { type: "text-delta", text: "before steer" };
            yield {
              type: "tool-call-completed",
              callId: "read-1",
              toolCall: {
                type: "read",
                args: { path: "a.ts" },
                result: { status: "success", value: { content: "body" } },
              },
            };
            yield { type: "user-message-appended", userMessage: { text: "redirect" } };
            yield { type: "text-delta", text: "after steer" };
            await hold;
          },
          wait: async () => {
            await hold;
            settled = true;
            return { status: "finished" };
          },
          cancel: async () => undefined,
          onDidChangeStatus: () => () => undefined,
          conversation: async () => [
            {
              type: "conversationTurn",
              turn: {
                userMessage: { text: "start" },
                userMessages: settled
                  ? [{ text: "start" }, { text: "redirect" }]
                  : [{ text: "start" }],
                steps: [
                  { type: "assistantMessage", message: { text: "before steer" } },
                  {
                    type: "toolCall",
                    message: {
                      type: "read",
                      args: { path: "a.ts" },
                      result: { status: "success", value: { content: "body" } },
                    },
                  },
                  ...(settled
                    ? [{ type: "assistantMessage", message: { text: "after steer" } }]
                    : []),
                ],
              },
            },
          ],
        },
      ],
    };

    const count = (
      state: {
        messages: Array<{
          content: string;
          role: string;
          parts: Array<{ type: string; content?: string; toolName?: string }>;
        }>;
      },
      text: string,
    ) => {
      const users = state.messages
        .filter((message) => message.role === "user")
        .map((message) => message.content);
      const texts = state.messages
        .filter((message) => message.role === "assistant")
        .flatMap((message) =>
          message.parts.filter((part) => part.type === "text").map((part) => part.content),
        );
      return [...users, ...texts].filter((fragment) => fragment === text).length;
    };
    const toolCount = (state: {
      messages: Array<{ parts: Array<{ type: string; toolName?: string }> }>;
    }) =>
      state.messages
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool-invocation").length;

    const state = await resumeSession("agent-1", undefined);
    const deadline = Date.now() + 2_000;
    while (!state.messages.some((message) => message.content === "after steer")) {
      if (Date.now() > deadline) throw new Error("recovered stream did not render the steer");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(state.status).toBe("running");
    expect(count(state, "start")).toBe(1);
    expect(count(state, "before steer")).toBe(1);
    expect(count(state, "redirect")).toBe(1);
    expect(count(state, "after steer")).toBe(1);
    expect(toolCount(state)).toBe(1);
    const inFlightBytes = state.uncheckedTranscriptBytes;
    expect(inFlightBytes).toBeGreaterThan(0);
    noteRowRevised(state, state.messages[0]!.id);
    expect(revisedRowIds(state)?.length).toBeGreaterThan(0);
    release();
    await state.recoveringRun;
    expect(revisedRowIds(state)).toBeUndefined();
    expect(count(state, "start")).toBe(1);
    expect(count(state, "before steer")).toBe(1);
    expect(count(state, "redirect")).toBe(1);
    expect(count(state, "after steer")).toBe(1);
    expect(toolCount(state)).toBe(1);
    expect(
      state.messages.filter((message) => message.role === "user").map((message) => message.content),
    ).toEqual(["start", "redirect"]);
  });

  test("historic createPlan turns are marked for plan review", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              userMessage: { text: "plan the split" },
              steps: [
                {
                  type: "toolCall",
                  message: {
                    type: "createPlan",
                    args: { plan: "# Split\n\nDo it." },
                    result: { status: "success", value: {} },
                  },
                },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    const assistant = state.messages.find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({ planReview: true });
    expect(assistant?.parts[0]).toMatchObject({
      toolName: "createPlan",
      toolOutput: "# Split\n\nDo it.",
    });
    expect(assistant?.parts[0]).not.toMatchObject({ toolArgs: { plan: expect.anything() } });
  });

  test("a read-only session's rebuilt createPlan turn offers no plan to approve", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const run = {
      id: "run-read-only-plan",
      status: "running",
      createdAt: Date.now(),
      supports: () => true,
      async *stream() {
        await hold;
        yield* [];
      },
      wait: async () => {
        run.status = "finished";
        return { status: "finished" };
      },
      conversation: async () => [
        {
          type: "conversationTurn",
          turn: {
            userMessage: { text: "review it" },
            steps: [
              {
                type: "toolCall",
                message: {
                  type: "createPlan",
                  args: { plan: "# Findings\n\nNone." },
                  result: { status: "success", value: {} },
                },
              },
              { type: "assistantMessage", message: { text: "Review done." } },
            ],
          },
        },
      ],
      cancel: async () => undefined,
      onDidChangeStatus: () => () => undefined,
    };
    runs = { items: [run] };

    const state = await resumeSession("agent-read-only-plan", undefined);
    // The workflow's read-only boundary, as its prompt sets it.
    state.readOnly = true;
    release();
    await state.recoveringRun;

    const assistants = state.messages.filter((message) => message.role === "assistant");
    expect(assistants.map((message) => message.content)).toEqual(["", "Review done."]);
    expect(assistants.map((message) => message.planReview)).toEqual([false, false]);
    expect(assistants[0]?.parts[0]).toMatchObject({ toolName: "createPlan" });
  });

  test("historic createPlan variants are marked consistently with the renderer", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              steps: ["CreatePlan", "create_plan"].map((type) => ({
                type: "toolCall",
                message: {
                  type,
                  args: { plan: `# ${type}\n\nDo it.` },
                  result: { status: "success", value: {} },
                },
              })),
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    const assistant = state.messages.find((message) => message.role === "assistant");
    expect(assistant).toMatchObject({ planReview: true });
    expect(
      assistant?.parts.map((part) => part.type === "tool-invocation" && part.toolName),
    ).toEqual(["CreatePlan", "create_plan"]);
  });

  test("historic createPlan metadata stays inside the configured byte bounds", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              steps: [
                {
                  type: "toolCall",
                  message: {
                    type: "createPlan",
                    args: { name: "n".repeat(MAX_TOOL_TITLE_BYTES * 2), plan: "# Plan" },
                    result: { status: "success", value: {} },
                  },
                },
                {
                  type: "toolCall",
                  message: {
                    type: "createPlan",
                    args: { plan: `# ${"h".repeat(MAX_TOOL_TITLE_BYTES * 2)}` },
                    result: { status: "success", value: {} },
                  },
                },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    const assistant = state.messages.find((message) => message.role === "assistant");
    const plans = assistant?.parts.filter((part) => part.type === "tool-invocation") ?? [];
    expect(plans).toHaveLength(2);
    expect(
      plans.every((plan) => Buffer.byteLength(plan.toolTitle ?? "") <= MAX_TOOL_TITLE_BYTES),
    ).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(plans[0]!.toolArgs))).toBeLessThanOrEqual(
      MAX_TOOL_ARGUMENT_BYTES,
    );
    expect(plans[1]!.toolArgs).toBeUndefined();
  });

  test("settles replayed sub-agents rather than showing them as running", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              steps: [
                {
                  type: "toolCall",
                  message: {
                    type: "task",
                    args: { description: "audit" },
                    result: { status: "success", value: { isBackground: true } },
                  },
                },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    // Replayed history is settled by definition: whatever these children were
    // doing, they are not doing it on this bridge's watch.
    expect(state.messages[0]!.parts[0]).toMatchObject({ agentState: "finished" });
    expect(state.activeSubagentDescriptors.size).toBe(0);
  });

  test("replayed calls keep their reported duration and sub-agent model", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              steps: [
                {
                  type: "toolCall",
                  message: {
                    type: "task",
                    args: { description: "audit", model: "m-2" },
                    result: { status: "success", value: { isBackground: false, durationMs: 900 } },
                  },
                },
                {
                  type: "toolCall",
                  message: {
                    type: "computerUse",
                    args: { actions: [{ type: "screenshot" }] },
                    result: { status: "success", value: { actionCount: 1, durationMs: 60 } },
                  },
                },
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    const [task, computerUse] = state.messages[0]!.parts;
    expect(task).toMatchObject({ subagentModelId: "m-2", toolDurationMs: 900 });
    expect(computerUse).toMatchObject({ toolName: "computerUse", toolDurationMs: 60 });
  });

  test("a replayed saved screen recording keeps its openable file row", async () => {
    const recording = (mode: string, value: Record<string, unknown>) => ({
      type: "toolCall",
      message: { type: "recordScreen", args: { mode }, result: { status: "success", value } },
    });
    runs = {
      items: [
        conversationRun([
          {
            type: "conversationTurn",
            turn: {
              steps: [
                recording("SAVE_RECORDING", {
                  path: "/workspace/rec.mp4",
                  recordingDurationMs: 4200,
                }),
                recording("DISCARD_RECORDING", {}),
              ],
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-recording", undefined);
    const parts = state.messages[0]!.parts;
    const tools = parts.filter((part) => part.type === "tool-invocation");
    expect(tools.map((part) => part.toolOutput)).toEqual([
      "Recording saved (4.2 s) to /workspace/rec.mp4",
      "Recording discarded. No video was kept.",
    ]);
    // Only the saved recording is offered, beside its own card.
    expect(parts.filter((part) => part.type === "file")).toEqual([
      expect.objectContaining({
        content: "/workspace/rec.mp4",
        fileUrl: "file:///workspace/rec.mp4",
        sourcePartId: `file:${tools[0]!.toolUseId}`,
      }),
    ]);
  });

  test.each(["success", "error"] as const)(
    "computer-use screenshots survive resume and recovered %s runs without duplicates",
    async (status) => {
      const screenshotPath = "/workspace/screenshots/computer-use.png";
      const message = {
        type: "computerUse",
        args: { description: "Inspect the page", actions: [{ type: "screenshot" }] },
        result:
          status === "success"
            ? { status, value: { screenshotPath, actionCount: 1 } }
            : { status, error: { screenshotPath, message: "Click failed" } },
      };
      const turns = [
        { type: "conversationTurn", turn: { steps: [{ type: "toolCall", message }] } },
      ];
      const assertScreenshot = (state: Awaited<ReturnType<typeof resumeSession>>) => {
        const assistant = state.messages.find((entry) => entry.role === "assistant")!;
        const tools = assistant.parts.filter((part) => part.type === "tool-invocation");
        const images = assistant.parts.filter((part) => part.type === "image");
        expect(tools).toHaveLength(1);
        expect(tools[0]).toMatchObject({ toolState: status === "success" ? "success" : "failure" });
        expect(images).toHaveLength(1);
        expect(images[0]).toMatchObject({
          content: "Inspect the page",
          sourcePartId: `image:${tools[0]!.toolUseId}`,
          sourceMessageId: assistant.id,
          imageSource: "viewed",
          filename: screenshotPath,
          fileUrl: `file://${screenshotPath}`,
        });
      };

      runs = { items: [conversationRun(turns)] };
      assertScreenshot(await resumeSession("agent-screenshot", undefined));

      let settled = false;
      runs = {
        items: [
          {
            ...conversationRun([]),
            id: "run-screenshot",
            get status() {
              return settled ? (status === "error" ? "error" : "finished") : "running";
            },
            createdAt: Date.now(),
            conversation: async () => (settled ? turns : []),
            async *stream() {
              const event = {
                type: "tool-call-completed",
                callId: "computer-1",
                toolCall: message,
              };
              yield event;
              yield event;
            },
            wait: async () => {
              settled = true;
            },
            cancel: async () => undefined,
            onDidChangeStatus: () => () => undefined,
          },
        ],
      };
      const recovered = await resumeSession("agent-recovered-screenshot", undefined);
      await recovered.recoveringRun;
      assertScreenshot(recovered);
      expect(recovered.status).toBe(status === "error" ? "error" : "idle");
    },
  );

  test("renders a shell turn from its own record", async () => {
    runs = {
      items: [
        conversationRun([
          {
            type: "shellConversationTurn",
            turn: {
              shellCommand: { command: "bun test" },
              shellOutput: { stdout: "ok" },
            },
          },
        ]),
      ],
    };

    const state = await resumeSession("agent-1", undefined);
    expect(state.messages[0]!.parts[0]).toMatchObject({
      toolName: "shell",
      toolState: "success",
    });
  });

  test("skips a run whose conversation the SDK says it cannot serve", async () => {
    runs = { items: [conversationRun([{ type: "conversationTurn", turn: {} }], false)] };
    const state = await resumeSession("agent-1", undefined);
    expect(state.messages).toEqual([]);
  });

  /**
   * A resumed conversation whose history could not be read is still a working
   * session, so a failed replay degrades to an empty transcript rather than a
   * failed resume.
   */
  test("a history read that throws still yields a usable session", async () => {
    listRunsFails = true;
    const state = await resumeSession("agent-1", undefined);
    expect(state.agentId).toBe("agent-1");
    expect(state.messages).toEqual([]);
    expect(sessions.get(state.id)).toBe(state);
  });

  test("a malformed turn is ignored rather than fatal", async () => {
    runs = {
      items: [conversationRun([null, "nonsense", { type: "conversationTurn" }, { turn: 7 }])],
    };
    const state = await resumeSession("agent-1", undefined);
    expect(state.messages).toEqual([]);
  });

  test("carries the caller's composer selection into the resumed session", async () => {
    const state = await resumeSession("agent-1", { modelId: "composer-2.5", modeId: "plan" });
    expect(state.composer.selectedModelId).toBe("composer-2.5");
    expect(state.composer.selectedModeId).toBe("plan");
  });

  test("applies the backend policy before adopting a resumed agent", async () => {
    const state = await resumeSession("agent-1", undefined, {
      id: "interactive-container",
      sandbox: "container",
      approvals: "deny",
      projectResources: true,
      networkAccess: "restricted",
    });
    expect(state.policy).toMatchObject({
      id: "interactive-container",
      approvals: "deny",
      projectResources: true,
    });
  });
});

describe("change evidence from replayed history", () => {
  let spool: InstanceType<typeof ChangeEvidenceSpool>;
  let restoreEvidence: () => void;

  beforeEach(() => {
    spool = new ChangeEvidenceSpool();
    restoreEvidence = useChangeEvidenceForTests(spool, "host-worker");
  });

  const fileTools = [
    {
      type: "toolCall",
      message: {
        type: "edit",
        args: { path: "a.ts" },
        result: { status: "success", value: { linesAdded: 1, linesRemoved: 1, diffString: "+ x" } },
      },
    },
    {
      type: "toolCall",
      message: {
        type: "write",
        args: { path: "b.ts", fileText: "b\n" },
        result: { status: "success", value: { path: "b.ts", linesCreated: 1, fileSize: 2 } },
      },
    },
    {
      type: "toolCall",
      message: {
        type: "delete",
        args: { path: "c.ts" },
        result: { status: "success", value: { fileSize: 1 } },
      },
    },
  ];

  test("history rebuilt without call ids produces no frames", async () => {
    try {
      runs = {
        items: [
          conversationRun([
            {
              type: "conversationTurn",
              turn: { userMessage: { text: "change files" }, steps: fileTools },
            },
          ]),
        ],
      };
      const state = await resumeSession("agent-evidence-history", undefined);

      // The cards are there; nothing was matched to an operation.
      expect(
        state.messages.flatMap((message) =>
          message.parts.flatMap((part) => (part.type === "tool-invocation" ? [part.toolName] : [])),
        ),
      ).toEqual(["edit", "write", "delete"]);
      expect(spool.read(0).entries).toEqual([]);
    } finally {
      restoreEvidence();
    }
  });

  test("a re-adopted run reports its tail by call id, as reconciliation, never measured", async () => {
    try {
      runs = {
        items: [
          {
            id: "run-evidence-recovered",
            status: "running",
            createdAt: Date.now(),
            supports: () => true,
            async *stream() {
              yield {
                type: "tool-call-started",
                callId: "edit-1",
                toolCall: { type: "edit", args: { path: "a.ts" } },
              };
              yield {
                type: "tool-call-completed",
                callId: "edit-1",
                toolCall: {
                  type: "edit",
                  args: { path: "a.ts" },
                  result: { status: "success", value: { linesAdded: 2, linesRemoved: 0 } },
                },
              };
            },
            wait: async () => ({ status: "finished" }),
            cancel: async () => undefined,
            onDidChangeStatus: () => () => undefined,
            conversation: async () => [
              {
                type: "conversationTurn",
                turn: { userMessage: { text: "change files" }, steps: fileTools },
              },
            ],
          },
        ],
      };
      const state = await resumeSession("agent-evidence-recovered", undefined);
      await state.recoveringRun;

      const entries = spool.read(0).entries;
      expect(entries.every((entry) => entry.type === "frame")).toBe(true);
      const frames = entries.flatMap((entry) => (entry.type === "frame" ? [entry.frame] : []));
      expect(
        frames.map((frame) => [
          frame.source.conversationId,
          frame.source.callId,
          frame.source.mode,
          frame.source.turnId,
          frame.event.kind === "tool" ? frame.event.phase : frame.event.kind,
        ]),
      ).toEqual([
        [state.id, "edit-1", "reconciliation", undefined, "running"],
        [state.id, "edit-1", "reconciliation", undefined, "succeeded"],
      ]);
    } finally {
      restoreEvidence();
    }
  });
});

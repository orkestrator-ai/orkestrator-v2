/**
 * The HTTP contract, exercised through the real router.
 *
 * These are the assertions that matter most: the backend's shared bridge
 * provider parses these exact payloads for Claude, Codex and the ACP agents
 * too, so a field or status code that drifts here is a Cursor tab that stops
 * working while every unit test still passes.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Cursor } from "@cursor/sdk";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_CONFIG_REPORTING_VERSION } from "@orkestrator/protocol/mcp-management";
import {
  detachAgent,
  ensureAgent,
  setCursorMcpConfigHomeForTests,
  setCursorMcpFingerprintForTests,
  useCursorAgentForTests,
} from "./agent-session.js";
import { authToken } from "./config.js";
import { route } from "./http.js";
import { modelSelection, useCursorModelsForTests } from "./models.js";
import { resetPlanAccountWindowsForTests } from "./plan-usage.js";
import { useCursorSdkRuntimeForTests } from "./sdk-runtime.js";
import { clientSessionKeys, sessions, type SessionState } from "./state.js";
import { attachFake, fakeAgent, type FakeAgent } from "./testing/fake-agent.js";
import { applyInteractionUpdate } from "./translate.js";
import {
  CURSOR_AUTHENTICATION_REQUIRED_MESSAGE,
  credentialStore,
  useCursorCredentialRuntimeForTests,
} from "./credentials.js";

let server: Server;
let baseUrl: string;
let restoreModels: () => void;
let restoreCredentials: () => void;

beforeEach(async () => {
  // No test here may reach Cursor (flake 0182). With CURSOR_API_KEY set,
  // session creation read the model catalogue (a 30 s bound, and the next
  // test's creation joined the same in-flight probe) and the status route
  // looked up the account with no bound at all, so the route, and the
  // afterEach waiting for the server to close, hung on the network. The
  // credential store is the empty one a CI runner has, not the host's login.
  restoreModels = useCursorModelsForTests({ list: async () => [] } as never);
  restoreCredentials = useCursorCredentialRuntimeForTests({
    store: {
      load: async () => undefined,
      save: async () => undefined,
      clear: async () => undefined,
    } as never,
    auth: Cursor.auth,
  });
  sessions.clear();
  clientSessionKeys.clear();
  server = createServer((request, response) => {
    void route(request, response, new AbortController().signal);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  sessions.clear();
  clientSessionKeys.clear();
  restoreCredentials();
  restoreModels();
});

// A response that must not wait on a cleanup the test holds open. Nothing here
// decides the outcome by elapsed time: when the route is correct the response
// settles by itself, and the watchdog only turns a real hang (the route
// awaiting the held promise forever) into a failure instead of a stuck run.
const HELD_WATCHDOG_MS = 30_000;
async function notHeldBy<T>(response: Promise<T>, message: string): Promise<T> {
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      response,
      new Promise<never>((_, reject) => {
        watchdog = setTimeout(() => reject(new Error(message)), HELD_WATCHDOG_MS);
      }),
    ]);
  } finally {
    clearTimeout(watchdog);
  }
}

/**
 * The repository-wide test preload installs a browser-like `fetch` for UI
 * tests, which applies CORS to these loopback requests and rejects them. Bun's
 * native client is the same escape hatch the ACP bridge's harness uses.
 */
const nativeFetch = Bun.fetch;
const defaultPolicy = {
  id: "interactive-host",
  sandbox: "none",
  approvals: "auto-approve",
  projectResources: false,
  networkAccess: "full",
} as const;

async function call(
  path: string,
  init: RequestInit & { token?: string | null } = {},
): Promise<Response> {
  const { token = authToken, ...rest } = init;
  return nativeFetch(`${baseUrl}${path}`, {
    ...rest,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(rest.headers as Record<string, string> | undefined),
    },
  });
}

async function createSession(body: Record<string, unknown> = {}): Promise<SessionState> {
  const response = await call("/session/create", {
    method: "POST",
    body: JSON.stringify({ policy: defaultPolicy, ...body }),
  });
  expect(response.status).toBe(201);
  const payload = (await response.json()) as { sessionId: string };
  return sessions.get(payload.sessionId)!;
}

describe("authentication", () => {
  test("health is reachable without a token so a launcher can poll it", async () => {
    const response = await call("/global/health", { token: null });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, provider: "cursor" });
  });

  test("every other route refuses an absent or wrong token", async () => {
    expect((await call("/global/auth-check", { token: null })).status).toBe(401);
    expect((await call("/global/auth-check", { token: "wrong" })).status).toBe(401);
    expect((await call("/global/auth-check")).status).toBe(200);
  });

  test("reports missing Cursor credentials as authoritative session readiness", async () => {
    const previousApiKey = process.env.CURSOR_API_KEY;
    delete process.env.CURSOR_API_KEY;
    const load = spyOn(credentialStore, "load").mockResolvedValue(undefined);
    try {
      const state = await createSession();
      const status = (await (await call(`/session/${state.id}/status`)).json()) as Record<
        string,
        unknown
      >;
      expect(status.readiness).toEqual({
        state: "authentication-required",
        message: CURSOR_AUTHENTICATION_REQUIRED_MESSAGE,
        signIn: { kind: "browser-url" },
      });

      const prompt = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hello", requestId: "missing-auth" }),
      });
      expect(prompt.status).toBe(401);
      expect(await prompt.json()).toEqual({
        error: CURSOR_AUTHENTICATION_REQUIRED_MESSAGE,
        kind: "authentication-required",
      });
    } finally {
      load.mockRestore();
      if (previousApiKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = previousApiKey;
    }
  });

  test("reports an authenticated credential as ready", async () => {
    const previousApiKey = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "status-test-key";
    try {
      const state = await createSession();
      const status = (await (await call(`/session/${state.id}/status`)).json()) as Record<
        string,
        unknown
      >;
      expect(status.readiness).toEqual({ state: "ready" });
    } finally {
      if (previousApiKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = previousApiKey;
    }
  });

  test("a hung account lookup neither holds status nor signs the session out", async () => {
    // #1526: `Cursor.me` only builds the account label, and it used to
    // be awaited with no bound, so a hung network hung this route.
    const previousApiKey = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = "hung-lookup-key";
    let lookups = 0;
    restoreCredentials();
    restoreCredentials = useCursorCredentialRuntimeForTests({
      store: {
        load: async () => undefined,
        save: async () => undefined,
        clear: async () => undefined,
      } as never,
      auth: Cursor.auth,
      me: (() => {
        lookups += 1;
        return new Promise(() => undefined);
      }) as typeof Cursor.me,
      meTimeoutMs: 20,
    });
    try {
      const state = await createSession();
      const status = (await (
        await call(`/session/${state.id}/status`, { signal: AbortSignal.timeout(2_000) })
      ).json()) as Record<string, unknown>;
      expect(status.readiness).toEqual({ state: "ready" });

      const auth = await call("/global/auth", { signal: AbortSignal.timeout(2_000) });
      expect(await auth.json()).toMatchObject({
        state: "signed-in",
        account: { label: "Cursor account" },
      });
      // Both reads waited on the one outstanding request.
      expect(lookups).toBe(1);
    } finally {
      if (previousApiKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = previousApiKey;
    }
  });

  test("an attached agent is ready without reading credentials", async () => {
    const state = await createSession();
    attachFake(state);
    const load = spyOn(credentialStore, "load").mockRejectedValue(
      new Error("attached sessions must not load credentials"),
    );
    try {
      const status = (await (await call(`/session/${state.id}/status`)).json()) as Record<
        string,
        unknown
      >;
      expect(status.readiness).toEqual({ state: "ready" });
      expect(load).not.toHaveBeenCalled();
    } finally {
      load.mockRestore();
    }
  });
});

describe("session creation", () => {
  test("returns the shared session projection", async () => {
    const response = await call("/session/create", {
      method: "POST",
      body: JSON.stringify({
        clientSessionKey: "k",
        model: "composer-2",
        mode: "plan",
        policy: defaultPolicy,
      }),
    });
    expect(response.status).toBe(201);
    const payload = (await response.json()) as Record<string, unknown>;
    expect(payload).toMatchObject({
      provider: "cursor",
      status: "idle",
      messages: [],
      baseIndex: 0,
    });
    expect(payload.sessionId).toBe(payload.id as string);
    expect(payload.composer).toMatchObject({
      selectedModelId: "composer-2",
      selectedModeId: "plan",
    });
  });

  test("stores a per-tab agentMcp and ignores a malformed one", async () => {
    const state = await createSession({
      agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "tab-secret" },
    });
    expect(state.agentMcp).toEqual({
      url: "http://127.0.0.1:4567/mcp",
      token: "tab-secret",
    });

    const rejected = await createSession({
      clientSessionKey: "malformed-mcp",
      agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "x".repeat(1025) },
    });
    expect(rejected.agentMcp).toBeUndefined();
  });

  test("records the read-only boundary before the session is attached", async () => {
    const state = await createSession({ mode: "plan", readOnly: true });

    expect(state.readOnly).toBe(true);
    expect(state.agent).toBeNull();
  });

  test("rejects a malformed read-only boundary at session creation", async () => {
    const response = await call("/session/create", {
      method: "POST",
      body: JSON.stringify({ policy: defaultPolicy, readOnly: "yes" }),
    });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "readOnly must be a boolean" });
  });

  test("recreating an idle session under a stricter boundary drops its warm agent", async () => {
    const state = await createSession({ clientSessionKey: "tab-1", readOnly: false });
    attachFake(state);

    const again = await createSession({ clientSessionKey: "tab-1", readOnly: true });

    // Creation is idempotent by client key, so this is the same session.
    expect(again).toBe(state);
    expect(again.readOnly).toBe(true);
    expect(again.agent).toBeNull();
  });

  test("refuses to move the read-only boundary of a running session", async () => {
    const state = await createSession({ clientSessionKey: "tab-2", readOnly: false });
    attachFake(state);
    state.status = "running";

    const response = await call("/session/create", {
      method: "POST",
      body: JSON.stringify({
        policy: defaultPolicy,
        clientSessionKey: "tab-2",
        readOnly: true,
      }),
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "Session is already running" });
    expect(state.readOnly).toBe(false);
    expect(state.agent).not.toBeNull();
  });

  test("status exposes token-delta progress while the first model call is running", async () => {
    const state = await createSession({ model: "grok-4.6" });
    state.status = "running";
    state.currentRunModelId = "grok-4.6";
    state.currentTurnUsage = {};
    applyInteractionUpdate(state, { type: "token-delta", tokens: 17 });

    const status = (await (await call(`/session/${state.id}/status`)).json()) as Record<
      string,
      unknown
    >;
    expect(status).toMatchObject({
      status: "running",
      contextUsage: {
        modelId: "grok-4.6",
        usedTokens: 17,
        lastTurnTokens: 17,
        sessionTokens: 17,
        estimated: true,
      },
    });
  });

  test("is idempotent by client session key", async () => {
    const first = await createSession({ clientSessionKey: "same" });
    const second = await createSession({ clientSessionKey: "same" });
    expect(second.id).toBe(first.id);
    expect(sessions.size).toBe(1);
  });

  test("rejects an oversized client session key", async () => {
    const response = await call("/session/create", {
      method: "POST",
      body: JSON.stringify({ clientSessionKey: "k".repeat(600) }),
    });
    expect(response.status).toBe(400);
  });

  test("rejects session creation without a backend execution policy", async () => {
    const response = await call("/session/create", {
      method: "POST",
      body: JSON.stringify({ clientSessionKey: "missing-policy" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "policy is required" });
  });

  test("rejects session resume without a backend execution policy", async () => {
    const response = await call("/session/resume", {
      method: "POST",
      body: JSON.stringify({ sessionId: "cursor-agent-1" }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "policy is required" });
  });

  test("refuses a second resume of the same agent under a different policy id", async () => {
    const existing = await createSession();
    existing.agentId = "cursor-shared-agent";
    const denied = await call("/session/resume", {
      method: "POST",
      body: JSON.stringify({
        sessionId: "cursor-shared-agent",
        policy: {
          id: "coordinator-read-only",
          sandbox: "provider",
          approvals: "deny",
          projectResources: false,
          capabilityPolicy: { deny: ["file.write", "file.patch", "shell.mutate", "network"] },
          networkAccess: "restricted",
        },
      }),
    });
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({
      code: "policy-widening-refused",
      widened: ["id"],
    });
    expect(existing.policy?.id).toBe("interactive-host");
  });
});

describe("liveness routes", () => {
  test("status exposes the provider identity accepted by resume", async () => {
    const state = await createSession();
    state.agentId = "cursor-agent-1";

    expect(await (await call(`/session/${state.id}/status`)).json()).toMatchObject({
      resumableSessionId: "cursor-agent-1",
    });
  });

  test("an unknown session answers activity in band rather than 404", async () => {
    const response = await call("/session/nope/activity");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      changeEvidence: expect.any(Object),
      activity: "missing",
    });
  });

  test("other routes on an unknown session are a plain 404", async () => {
    expect((await call("/session/nope/status")).status).toBe(404);
  });

  test("routes usage explicitly and rejects unknown session subpaths", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    state.usage = {
      turn: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
      updatedAt: new Date(0).toISOString(),
    };
    const getUsage = spyOn(agent, "getUsage").mockResolvedValue({ runs: [] });

    const usage = await call(`/session/${state.id}/usage`);
    expect(usage.status).toBe(200);
    expect(getUsage).toHaveBeenCalledTimes(1);
    expect(await usage.json()).toHaveProperty("contextUsage");

    const unknown = await call(`/session/${state.id}/unknown`, { method: "DELETE" });
    expect(unknown.status).toBe(404);
    expect(sessions.has(state.id)).toBe(true);
  });

  test("reports working while a turn is in flight and idle once it settles", async () => {
    const state = await createSession();
    expect(await (await call(`/session/${state.id}/activity`)).json()).toEqual({
      changeEvidence: expect.any(Object),
      contextGeneration: expect.any(String),
      activity: "idle",
    });

    state.status = "running";
    expect(await (await call(`/session/${state.id}/activity`)).json()).toEqual({
      changeEvidence: expect.any(Object),
      contextGeneration: expect.any(String),
      activity: "working",
    });
  });

  test("a background child keeps the session working after its turn ends", async () => {
    const state = await createSession();
    state.status = "idle";
    state.activeSubagentDescriptors.set("launch", { toolState: "success" });
    expect(await (await call(`/session/${state.id}/activity`)).json()).toEqual({
      changeEvidence: expect.any(Object),
      contextGeneration: expect.any(String),
      activity: "working",
    });
  });

  test("activity does not refresh liveness, so idle detaching stays reachable", async () => {
    const state = await createSession();
    state.lastAccessed = 0;
    state.health.recordUnknown("future-update");
    await call(`/session/${state.id}/activity`);
    await call(`/session/${state.id}/dispatch?requestId=x`);
    const health = await call(`/session/${state.id}/runtime-health`);
    expect(await health.json()).toMatchObject({
      summary: { drift: { unknownEvents: 1, unknownKinds: ["future-update"] } },
      notices: [],
    });
    expect(state.lastAccessed).toBe(0);

    await call(`/session/${state.id}/status`);
    expect(state.lastAccessed).toBeGreaterThan(0);
  });

  test("runtime health carries the producer bound counters, and nothing of the content", async () => {
    const state = await createSession();
    applyInteractionUpdate(state, { type: "text-delta", text: "private prompt echo" });
    const body = await (await call(`/session/${state.id}/runtime-health`)).json();
    expect(body.transcriptBounds).toMatchObject({
      checks: 1,
      exactChecks: 0,
      maxCheckMs: expect.any(Number),
      limits: { childParts: expect.any(Number), childBytes: expect.any(Number) },
    });
    expect(JSON.stringify(body.transcriptBounds)).not.toContain("private");
  });

  test("runtime health reports the attached agent's MCP configuration without attaching", async () => {
    const home = await mkdtemp(join(tmpdir(), "cursor-http-mcp-config-"));
    setCursorMcpConfigHomeForTests(home);
    const { restore } = stubEnsureAgentResume(fakeAgent());
    try {
      const state = await createSession();
      await detachAgent(state);
      state.agentId = "kept-conversation";
      state.lastAccessed = 0;
      const detached = await (await call(`/session/${state.id}/runtime-health`)).json();
      expect(detached.mcpConfig).toBeUndefined();
      // Still marked: the backend must not read this bridge as an older one.
      expect(detached.mcpConfigReporting).toBe(MCP_CONFIG_REPORTING_VERSION);
      expect(
        (await (await call(`/session/unknown-session/runtime-health`)).json()).mcpConfigReporting,
      ).toBe(MCP_CONFIG_REPORTING_VERSION);
      // The read attached nothing and refreshed nothing.
      expect(state.agent).toBeNull();
      expect(state.lastAccessed).toBe(0);

      await ensureAgent(state);
      const attached = await (await call(`/session/${state.id}/runtime-health`)).json();
      expect(attached.mcpConfig).toMatchObject({
        fingerprint: expect.any(String),
        sources: { user: "absent" },
        builtAt: expect.any(String),
      });
      expect(state.lastAccessed).toBe(0);
    } finally {
      restore();
      setCursorMcpConfigHomeForTests();
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("prompt dispatch", () => {
  test("carries a container policy through a read-only prompt", async () => {
    const state = await createSession({
      readOnly: true,
      policy: {
        id: "pipeline",
        sandbox: "container",
        approvals: "auto-approve",
        projectResources: true,
        networkAccess: "restricted",
      },
    });
    const agent = attachFake(state);

    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "review", requestId: "read-only", readOnly: true }),
    });

    expect(response.status).toBe(202);
    expect(state.policy).toMatchObject({ sandbox: "container", networkAccess: "restricted" });
    expect(state.readOnly).toBe(true);
    expect(agent.sends).toHaveLength(1);
  });

  test("each prompt attaches the agent with or without its own switch to plan mode", async () => {
    const state = await createSession();
    const agent = fakeAgent({ initialModel: modelSelection(state.composer) });
    const { restore } = stubEnsureAgentResume(agent);
    const attached: Array<{ how: string; disallowedTools?: unknown }> = [];
    const attach = (how: string) => (options: { disallowedTools?: unknown }) => {
      attached.push({ how, disallowedTools: options.disallowedTools });
      return Promise.resolve(agent);
    };
    const restoreAttach = useCursorAgentForTests({
      create: attach("create"),
      resume: (_agentId: string, options: object) => attach("resume")(options),
    } as unknown as Parameters<typeof useCursorAgentForTests>[0]);
    const prompt = async (body: Record<string, unknown>) => {
      const response = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "go", requestId: crypto.randomUUID(), ...body }),
      });
      expect(response.status).toBe(202);
      await state.turnCompletion;
      return (agent.sends.at(-1)!.options as { mode?: string }).mode;
    };
    try {
      expect(await prompt({ mode: "build", preventPlanMode: true })).toBe("agent");
      expect(attached).toEqual([{ how: "create", disallowedTools: ["switchMode"] }]);

      // A person's Plan in the same tab. The guard of the turn before is gone,
      // also from the attached agent, and one on the prompt itself is ignored.
      expect(await prompt({ mode: "plan", preventPlanMode: true })).toBe("plan");
      expect(state.preventPlanMode).toBe(false);
      expect(attached.slice(1)).toEqual([{ how: "resume", disallowedTools: undefined }]);
      expect(await prompt({ mode: "plan" })).toBe("plan");
      expect(attached).toHaveLength(2);

      // The next automated turn is guarded again.
      expect(await prompt({ mode: "build", preventPlanMode: true })).toBe("agent");
      expect(attached.slice(2)).toEqual([{ how: "resume", disallowedTools: ["switchMode"] }]);

      // Naming no mode, it is still a Build turn, whatever the tab was left in.
      expect(await prompt({ mode: "plan" })).toBe("plan");
      expect(await prompt({ preventPlanMode: true })).toBe("agent");
      expect(state.preventPlanMode).toBe(true);
      expect(agent.sends).toHaveLength(6);
    } finally {
      restoreAttach();
      restore();
    }
  });

  test("accepts a turn, records it, and renders the streamed reply", async () => {
    const state = await createSession();
    let release = () => undefined as void;
    attachFake(state, {
      updates: [
        { type: "text-delta", text: "Working" },
        {
          type: "tool-call-completed",
          callId: "c1",
          modelCallId: "m1",
          toolCall: { type: "read", args: { path: "a.ts" } },
        },
      ],
      result: "done",
      hold: new Promise<void>((resolve) => {
        release = () => resolve();
      }),
    });

    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hello", requestId: "r1" }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });

    expect(state.messages[0]).toMatchObject({ role: "user", content: "hello" });
    expect(state.messages[1]).toMatchObject({ role: "assistant", content: "Working" });

    // The journal can answer positively the moment the run has started.
    expect(await (await call(`/session/${state.id}/dispatch?requestId=r1`)).json()).toEqual({
      dispatch: "dispatched",
    });

    release();
    await waitFor(() => state.status !== "running");
    expect(state.messages[1]).toMatchObject({
      role: "assistant",
      content: "Working",
      parts: [
        { type: "text", content: "Working" },
        { type: "tool-invocation", toolName: "read", toolUseId: "c1" },
      ],
    });
    // The model answered after the call's result, so the run's final text is
    // a later step's, on a row of its own.
    expect(state.messages[2]).toMatchObject({
      role: "assistant",
      content: "done",
      parts: [{ type: "text", content: "done" }],
    });
  });

  test("records the turn's declared workflow-result attempt and clears it on the next prompt", async () => {
    const state = await createSession();
    attachFake(state);
    const slots = [
      { tool: "submit_brief", resultKey: "key-a" },
      { tool: "submit_risks", resultKey: "key-b" },
    ];
    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        prompt: "work",
        requestId: "graph-1",
        workflowResultTool: "submit_brief",
        workflowResultKey: "key-a",
        workflowResultSlots: slots,
        workflowResultExtraTools: ["read_artifact"],
      }),
    });
    expect(response.status).toBe(202);
    expect(state.workflowResultTurn).toEqual({
      tool: "submit_brief",
      resultKey: "key-a",
      slots,
      extraTools: ["read_artifact"],
    });
    await waitFor(() => state.status !== "running");

    const ordinary = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "chat", requestId: "plain-1" }),
    });
    expect(ordinary.status).toBe(202);
    expect(state.workflowResultTurn).toBeUndefined();
  });

  test("refuses malformed workflow-result fields before journaling", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    for (const fields of [
      { workflowResultTool: "submit_brief" },
      { workflowResultTool: "send_message", workflowResultKey: "key-a" },
      {
        workflowResultTool: "submit_brief",
        workflowResultKey: "key-a",
        workflowResultSlots: [{ tool: "submit_risks", resultKey: "key-b" }],
      },
      {
        workflowResultTool: "submit_brief",
        workflowResultKey: "key-a",
        workflowResultExtraTools: ["send_message"],
      },
      { workflowResultSlots: [{ tool: "submit_brief", resultKey: "key-a" }] },
    ]) {
      const response = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "work", requestId: "bad", ...fields }),
      });
      expect(response.status).toBe(400);
    }
    expect(state.promptJournal.has("bad")).toBe(false);
    expect(agent.sends).toHaveLength(0);
  });

  test("a repeat of the same request id is a duplicate, never a second turn", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "one", requestId: "r1" }),
    });
    await waitFor(() => state.status !== "running");

    const repeat = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "one", requestId: "r1" }),
    });
    expect(repeat.status).toBe(202);
    expect(await repeat.json()).toEqual({ accepted: true, duplicate: true });
    expect(agent.sends).toHaveLength(1);
  });

  test("a request id left ambiguous by a restart is refused, not replayed", async () => {
    const state = await createSession();
    attachFake(state);
    state.promptJournal.set("r1", { requestId: "r1", state: "ambiguous", acceptedAt: 0 });

    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "again", requestId: "r1" }),
    });
    expect(response.status).toBe(410);
    expect(((await response.json()) as { error: string }).error).toContain("new requestId");
    // And it reports lost, never dispatched, so a caller cannot read it as
    // delivered but can retire it without asking for a retry.
    expect(await (await call(`/session/${state.id}/dispatch?requestId=r1`)).json()).toEqual({
      dispatch: "lost",
    });
  });

  test("refuses a second turn while one is running", async () => {
    const state = await createSession();
    let release = () => undefined as void;
    attachFake(state, { hold: new Promise<void>((resolve) => (release = () => resolve())) });

    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "first", requestId: "r1" }),
    });
    const second = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "second", requestId: "r2" }),
    });
    expect(second.status).toBe(409);
    release();
  });

  test("refuses attach while a turn is running and leaves the agent in place", async () => {
    const state = await createSession();
    let release = () => undefined as void;
    const agent = attachFake(state, {
      hold: new Promise<void>((resolve) => (release = () => resolve())),
    });

    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "first", requestId: "r1" }),
    });
    const attach = await call(`/session/${state.id}/attach`, {
      method: "POST",
      body: JSON.stringify({
        agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "token-b" },
      }),
    });
    expect(attach.status).toBe(409);
    expect(await attach.json()).toEqual({ error: "Session is already running" });
    expect(state.agent).toBe(agent);
    expect(state.agentMcp).toBeUndefined();

    release();
    await waitFor(() => state.status !== "running");
    expect((await call(`/session/${state.id}/attach`, { method: "POST", body: "{}" })).status).toBe(
      200,
    );
    expect(state.agent).toBe(agent);
  });

  test("answers an idle /steer locally instead of starting a model turn", async () => {
    const state = await createSession();
    attachFake(state);
    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "/steer keep going", requestId: "idle-steer" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ accepted: true, local: true });
    expect(state.status).toBe("idle");
    expect(state.promptJournal.get("idle-steer")).toMatchObject({
      state: "completed",
      local: true,
    });
    expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(state.messages[1]?.content).toContain("no active Cursor turn to steer");

    const retry = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "/steer keep going", requestId: "idle-steer" }),
    });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ accepted: true, local: true, duplicate: true });
    expect(state.messages).toHaveLength(2);
  });

  test("an empty prompt with no attachment is a caller error", async () => {
    const state = await createSession();
    attachFake(state);
    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "   ", requestId: "r1" }),
    });
    expect(response.status).toBe(400);
    expect(state.promptJournal.has("r1")).toBe(false);
    expect(state.messages).toEqual([]);
    expect(state.uncheckedTranscriptBytes).toBe(0);
  });

  test("a run that fails to start rolls the turn back rather than wedging it", async () => {
    const state = await createSession();
    const revision = state.revision;
    attachFake(state, {
      // A defensive simulation of an SDK that emits progress before `send`
      // rejects. The rollback must clear state created in that narrow window.
      updatesBeforeStartFailure: [{ type: "token-delta", tokens: 9 }],
      failToStart: new Error("provider refused"),
    });

    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
    });
    // `send` was called, so whether the run started is unknown: a distinct
    // answer the backend parks, never a plain failure it would resubmit.
    expect(response.status).toBe(502);
    expect(await response.json()).toMatchObject({ kind: "dispatch-outcome-unknown" });
    expect(state.status).toBe("error");
    // Prompt claim, delivered token delta, then rollback. This proves the
    // estimate existed inside the failure window before the rollback cleared it.
    expect(state.revision).toBe(revision + 3);
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    expect((await (await call(`/session/${state.id}/status`)).json()) as object).not.toHaveProperty(
      "contextUsage.estimated",
    );
    // The record is kept as ambiguous evidence, so the dispatch probe cannot
    // answer that this id was never sent.
    expect(state.promptJournal.get("r1")).toMatchObject({ state: "ambiguous", sendFailed: true });
    expect(await (await call(`/session/${state.id}/dispatch?requestId=r1`)).json()).toEqual({
      dispatch: "unknown",
    });
    expect(state.messages).toEqual([]);
    expect(state.uncheckedTranscriptBytes).toBe(0);
    // The SDK agent that refused `send` must not be reused. Leaving it attached
    // is what makes the same HTTP 500 come back on every retry.
    expect(state.agent).toBeNull();
  });

  test("a send the SDK refused for a rate limit or MCP policy says so on /status", async () => {
    const { RateLimitError } = await import("@cursor/sdk");
    const state = await createSession();
    attachFake(state, {
      failToStart: new RateLimitError("Too many requests", {
        rateLimit: { limit: 50, remaining: 0 },
        retryAfterMs: 12_000,
      }),
    });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
    });
    const status = (await (await call(`/session/${state.id}/status`)).json()) as Record<
      string,
      unknown
    >;
    expect(status).toMatchObject({
      status: "error",
      failureReason: "rate-limit",
      failedTurn: { id: "r1" },
      rateLimits: [{ limit: 50, remaining: 0, usedPercent: 100, retryAfterMs: 12_000 }],
    });
    expect(state.turnFailure?.retryAfterMs).toBe(12_000);

    const blocked = await createSession();
    attachFake(blocked, {
      failToStart: Object.assign(new Error("Inline mcpServers were rejected"), {
        name: "InlineMcpServersBlockedError",
        servers: [{ name: "docs", reason: "teamPolicy", message: "blocked" }],
      }),
    });
    await call(`/session/${blocked.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", requestId: "r2" }),
    });
    const health = (await (await call(`/session/${blocked.id}/runtime-health`)).json()) as {
      notices: unknown[];
    };
    expect(health.notices).toContainEqual(
      expect.objectContaining({
        id: "cursor-inline-mcp-blocked",
        code: "config-not-applied",
        severity: "warning",
        subject: "docs",
      }),
    );
  });

  test("a send that fails to start releases the agent so a retry can re-attach", async () => {
    const state = await createSession();
    const refused = attachFake(state, { failToStart: new Error("provider refused") });
    const conversationId = state.agentId;

    const failed = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
    });
    expect(failed.status).toBe(502);
    expect(state.agent).toBeNull();
    expect(state.agentId).toBe(conversationId);
    expect(state.promptJournal.get("r1")?.state).toBe("ambiguous");
    expect(refused.sends).toHaveLength(1);

    const replacement = fakeAgent();
    const { restore, resumed } = stubEnsureAgentResume(replacement);
    try {
      const retry = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
      });
      expect(retry.status).toBe(202);
      expect(resumed).toEqual([conversationId]);
      expect(state.agent).toBe(replacement);
      expect(state.agent).not.toBe(refused);
      expect(state.agentId).toBe(conversationId);
      expect(refused.sends).toHaveLength(1);
      expect(replacement.sends).toHaveLength(1);
      // A same-process retry of the parked id re-dispatches under the same
      // SDK idempotency key, and its success settles the ambiguous record.
      expect(replacement.sends[0]!.options).toMatchObject({ idempotencyKey: "r1" });
      expect(["accepted", "completed"]).toContain(state.promptJournal.get("r1")!.state);
      expect(state.promptJournal.get("r1")?.sendFailed).toBeUndefined();
      expect(state.messages[0]).toMatchObject({ role: "user", content: "hi" });
    } finally {
      restore();
    }
  });

  test("a prompt adopts a config change at its own turn start and releases the claim if the resume fails", async () => {
    const state = await createSession();
    state.agentId = "kept-conversation";
    const first = fakeAgent();
    const { restore, resumed } = stubEnsureAgentResume(first);
    const readsWhileClaimed: boolean[] = [];
    let fingerprint = "before";
    setCursorMcpFingerprintForTests(async (target) => {
      readsWhileClaimed.push(target.dispatching);
      return fingerprint;
    });
    const refuseResume = useCursorAgentForTests({
      resume: async (agentId: string) => {
        resumed.push(agentId);
        if (resumed.length > 1) throw new Error("resume unavailable");
        return first;
      },
      create: async () => {
        throw new Error("a configuration change must never start a new conversation");
      },
    } as Parameters<typeof useCursorAgentForTests>[0]);
    try {
      expect(await ensureAgent(state)).toBe(first);
      readsWhileClaimed.length = 0;
      fingerprint = "after";

      const response = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "go", requestId: "config-1" }),
      });

      expect(response.status).toBe(500);
      // Read under the prompt's own claim: only `atTurnStart` gets that far.
      expect(readsWhileClaimed[0]).toBe(true);
      expect(resumed).toEqual(["kept-conversation", "kept-conversation"]);
      expect(first.sends).toHaveLength(0);
      expect(state.agent).toBeNull();
      expect(state.agentId).toBe("kept-conversation");
      expect(state.configResumePending).toBe(true);
      // The turn provably never ran: the claim and the prepared record go.
      expect(state.dispatching).toBe(false);
      expect(state.promptJournal.has("config-1")).toBe(false);
      expect(state.status).toBe("idle");
      expect(state.messages).toEqual([]);
    } finally {
      refuseResume();
      restore();
      setCursorMcpFingerprintForTests();
    }
  });

  test("a stalled detach does not hold the prompt 502 or steal a replacement agent", async () => {
    const state = await createSession();
    let finishCleanup: () => void = () => undefined;
    const cleanup = new Promise<void>((resolve) => {
      finishCleanup = resolve;
    });
    const refused = attachFake(state, {
      failToStart: new Error("provider refused"),
      holdDispose: cleanup,
    });
    state.workspaceWarmRelease = () => cleanup;
    state.hostedMcpClose = () => cleanup;

    const failed = await notHeldBy(
      call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
      }),
      "prompt 502 was held by detach cleanup",
    );
    expect(failed.status).toBe(502);
    expect(state.agent).toBeNull();
    expect(state.promptJournal.get("r1")?.state).toBe("ambiguous");
    expect(refused.sends).toHaveLength(1);

    const replacement = fakeAgent();
    const { restore } = stubEnsureAgentResume(replacement);
    try {
      const retry = await notHeldBy(
        call(`/session/${state.id}/prompt`, {
          method: "POST",
          body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
        }),
        "retry was held by the in-flight dispose",
      );
      expect(retry.status).toBe(202);
      expect(state.agent).toBe(replacement);
      expect(state.agent).not.toBe(refused);
      expect(refused.sends).toHaveLength(1);
      expect(replacement.sends).toHaveLength(1);

      finishCleanup();
      await Promise.resolve();
      expect(state.agent).toBe(replacement);
    } finally {
      finishCleanup();
      restore();
    }
  });

  test("a rejected detach still returns the prompt 502", async () => {
    const state = await createSession();
    const refused = attachFake(state, {
      failToStart: new Error("provider refused"),
      failDispose: new Error("dispose exploded"),
    });
    state.workspaceWarmRelease = async () => {
      throw new Error("warm release failed");
    };
    state.hostedMcpClose = async () => {
      throw new Error("mcp close failed");
    };

    const failed = await notHeldBy(
      call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
      }),
      "prompt 502 was held by a rejected detach",
    );
    expect(failed.status).toBe(502);
    expect(state.agent).toBeNull();
    expect(state.promptJournal.get("r1")?.state).toBe("ambiguous");
    expect(refused.sends).toHaveLength(1);

    const replacement = fakeAgent();
    const { restore } = stubEnsureAgentResume(replacement);
    try {
      const retry = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
      });
      expect(retry.status).toBe(202);
      expect(state.agent).toBe(replacement);
      expect(refused.sends).toHaveLength(1);
      await Promise.resolve();
      expect(state.agent).toBe(replacement);
    } finally {
      restore();
    }
  });

  test("starting a prompt clears an estimate left by the previous run", async () => {
    const state = await createSession();
    let release = () => undefined as void;
    attachFake(state, { hold: new Promise<void>((resolve) => (release = () => resolve())) });
    state.currentTurnOutputTokenEstimate = 42;
    state.currentRunUsageUpdatedAt = new Date(1).toISOString();

    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "next", requestId: "r1" }),
    });

    expect(response.status).toBe(202);
    expect(state.currentTurnOutputTokenEstimate).toBeUndefined();
    expect(state.currentRunUsageUpdatedAt).toBeUndefined();
    release();
    await waitFor(() => state.status !== "running");
  });

  test("a turn that ends in error is reported as a failed session", async () => {
    const state = await createSession();
    attachFake(state, { status: "error", errorMessage: "model unavailable" });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
    });
    await waitFor(() => state.status === "error");
    expect(state.error).toBe("model unavailable");
    expect(await (await call(`/session/${state.id}/dispatch?requestId=r1`)).json()).toEqual({
      dispatch: "dispatched",
    });
  });
});

describe("structured output", () => {
  test("parses a schema turn's final JSON value", async () => {
    const state = await createSession();
    attachFake(state, { updates: [{ type: "text-delta", text: '{"answer":42}' }] });

    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        prompt: "compute",
        requestId: "r1",
        outputSchema: { type: "object" },
      }),
    });
    await waitFor(() => state.status !== "running");

    const response = await call(`/session/${state.id}/structured-output?requestId=r1`);
    expect(await response.json()).toEqual({
      structuredOutput: { ok: true, provider: "cursor", requestId: "r1", value: { answer: 42 } },
    });
  });

  test("reports a turn that produced no JSON as an invalid result", async () => {
    const state = await createSession();
    attachFake(state, { updates: [{ type: "text-delta", text: "sorry, no" }] });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "c", requestId: "r1", outputSchema: { type: "object" } }),
    });
    await waitFor(() => state.status !== "running");

    const payload = (await (
      await call(`/session/${state.id}/structured-output?requestId=r1`)
    ).json()) as { structuredOutput: { ok: boolean } };
    expect(payload.structuredOutput.ok).toBe(false);
  });

  test("an unknown request id reads as null rather than 404", async () => {
    const state = await createSession();
    expect(await (await call(`/session/${state.id}/structured-output?requestId=x`)).json()).toEqual(
      { structuredOutput: null },
    );
  });
});

describe("transcript reads", () => {
  test("serves an incremental window anchored on the absolute index", async () => {
    const state = await createSession();
    attachFake(state, { updates: [{ type: "text-delta", text: "reply" }] });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "ask", requestId: "r1" }),
    });
    await waitFor(() => state.messages.length >= 2);

    const all = (await (await call(`/session/${state.id}/messages`)).json()) as {
      messages: unknown[];
      baseIndex: number;
    };
    expect(all.messages).toHaveLength(2);
    expect(all.baseIndex).toBe(0);

    const tail = (await (await call(`/session/${state.id}/messages?fromIndex=1`)).json()) as {
      messages: unknown[];
      baseIndex: number;
    };
    expect(tail.messages).toHaveLength(1);
    expect(tail.baseIndex).toBe(1);
  });

  test("serves only the newest messages for a tail limit", async () => {
    const state = await createSession();
    attachFake(state, { updates: [{ type: "text-delta", text: "reply" }] });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "ask", requestId: "r1" }),
    });
    await waitFor(() => state.messages.length >= 2);

    const newest = (await (await call(`/session/${state.id}/messages?limit=1`)).json()) as {
      messages: Array<{ id: string }>;
      baseIndex: number;
      messageWindow: { truncated: boolean; omittedMessages?: number };
    };
    expect(newest.messages.map((message) => message.id)).toEqual([state.messages.at(-1)!.id]);
    expect(newest.baseIndex).toBe(1);
    expect(newest.messageWindow).toMatchObject({ truncated: true, omittedMessages: 1 });

    // An unusable limit keeps the whole retained window, as an older reader expects.
    const whole = (await (await call(`/session/${state.id}/messages?limit=0`)).json()) as {
      messages: unknown[];
    };
    expect(whole.messages).toHaveLength(2);
  });

  test("an anchor below the retained window returns everything retained", async () => {
    const state = await createSession();
    state.droppedMessages = 10;
    const payload = (await (await call(`/session/${state.id}/messages?fromIndex=2`)).json()) as {
      baseIndex: number;
    };
    expect(payload.baseIndex).toBe(10);
  });

  test("carries provider errors and truncation metadata on the shared wire shape", async () => {
    const state = await createSession();
    state.status = "error";
    state.error = "model unavailable";
    state.droppedMessages = 3;
    state.droppedParts = 2;
    state.transcriptTruncated = true;

    const payload = (await (await call(`/session/${state.id}/messages`)).json()) as {
      error?: string;
      messageWindow?: {
        truncated?: boolean;
        omittedMessages?: number;
        omittedParts?: number;
      };
      totalMessages?: number;
    };
    expect(payload.error).toBe("model unavailable");
    expect(payload.messageWindow).toEqual({
      truncated: true,
      omittedMessages: 3,
      omittedParts: 2,
    });
    expect(payload.totalMessages).toBe(3);
  });
});

describe("composer configuration", () => {
  test("records a model change and applies it on the next turn", async () => {
    const state = await createSession({ model: "composer-2" });
    const agent = attachFake(state);

    const response = await call(`/session/${state.id}/config`, {
      method: "POST",
      body: JSON.stringify({ modelId: "composer-2.5", mode: "plan" }),
    });
    expect(response.status).toBe(200);
    expect((await response.json()) as Record<string, unknown>).toMatchObject({
      selectedModelId: "composer-2.5",
      selectedModeId: "plan",
    });
    // The warm agent is kept: every turn sends its own model and mode, so
    // honouring the change costs nothing and the conversation is not disturbed.
    expect(state.agent).not.toBeNull();

    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "go", requestId: "r1" }),
    });
    await waitFor(() => agent.sends.length > 0);
    expect(agent.sends[0]!.options).toMatchObject({
      model: { id: "composer-2.5" },
      mode: "plan",
    });
  });

  test("a model change sent alongside a prompt applies to that same turn", async () => {
    const state = await createSession({ model: "composer-2" });
    const agent = attachFake(state);

    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "go", requestId: "r1", model: "composer-2.5" }),
    });
    await waitFor(() => agent.sends.length > 0);
    // Without a per-send model this turn would silently run on the previous
    // selection, which is what the user sees as the picker being ignored.
    expect(agent.sends[0]!.options).toMatchObject({ model: { id: "composer-2.5" } });
  });

  test("refuses a config change mid-turn", async () => {
    const state = await createSession();
    state.status = "running";
    const response = await call(`/session/${state.id}/config`, {
      method: "POST",
      body: JSON.stringify({ modelId: "other" }),
    });
    expect(response.status).toBe(409);
  });
});

describe("cancellation", () => {
  test("cancels the run in flight", async () => {
    const state = await createSession();
    let release = () => undefined as void;
    const agent = attachFake(state, {
      hold: new Promise<void>((resolve) => (release = () => resolve())),
    });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "long", requestId: "r1" }),
    });

    const response = await call(`/session/${state.id}/cancel`, { method: "POST" });
    expect(await response.json()).toEqual({ cancelled: true });
    expect(agent.cancels).toBe(1);
    release();
    await waitFor(() => state.status !== "running");
  });

  test("cancelling an idle session is a no-op rather than an error", async () => {
    const state = await createSession();
    const response = await call(`/session/${state.id}/abort`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ cancelled: false });
  });

  /**
   * `cancelTurn` cannot exist until `agent.send` resolves, and that call sits
   * open for as long as the SDK takes to start a run. Answering 200/`cancelled`
   * there told the user the turn had stopped while it went on writing files.
   */
  test("a cancel sent before the run handle exists still stops the turn", async () => {
    const state = await createSession();
    let releaseSend = () => undefined as void;
    const agent = attachFake(state, {
      holdSend: new Promise<void>((resolve) => (releaseSend = () => resolve())),
    });

    const prompt = call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "long", requestId: "r1" }),
    });
    await waitFor(() => agent.sends.length > 0);

    const cancel = await call(`/session/${state.id}/cancel`, { method: "POST" });
    // Parked, not honoured: saying `cancelled` here would be a claim about a
    // run that does not exist yet.
    expect(cancel.status).toBe(202);
    expect(await cancel.json()).toEqual({ cancelled: false, pending: true });

    releaseSend();
    await prompt;
    await waitFor(() => agent.cancels > 0);
    expect(agent.cancels).toBe(1);
  });

  test("a parked cancel does not carry over to the next turn", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    state.pendingCancelPromptSequence = state.promptSequence + 1;

    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hello", requestId: "r1" }),
    });
    await waitFor(() => state.status !== "running");
    // The claim clears the park, so a cancel left over from an earlier turn
    // cannot stop one the user did ask for.
    expect(agent.cancels).toBe(0);
    expect(state.pendingCancelPromptSequence).toBeUndefined();
  });
});

describe("closing a session", () => {
  /**
   * Backend tab teardown closes every tab's session, so a bridge that did not
   * answer this leaked a session, its transcript and its attached agent on
   * every closed tab — silently, and without bound.
   */
  test("releases the agent and forgets the session", async () => {
    const state = await createSession({ clientSessionKey: "tab-1" });
    const agent = attachFake(state);
    let disposed = 0;
    (agent as unknown as Record<symbol, () => Promise<void>>)[Symbol.asyncDispose] = async () => {
      disposed += 1;
    };

    const response = await call(`/session/${state.id}/close`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ closed: true, retained: true });
    expect(disposed).toBe(1);
    expect(sessions.has(state.id)).toBe(false);
    expect(clientSessionKeys.has("tab-1")).toBe(false);

    // Gone means gone: a later read must not resurrect it, and activity has to
    // answer in band so the backend can tell this from an older bridge.
    expect((await call(`/session/${state.id}`)).status).toBe(404);
    expect(await (await call(`/session/${state.id}/activity`)).json()).toEqual({
      changeEvidence: expect.any(Object),
      activity: "missing",
    });
  });

  test("closing the same session twice is not an error the caller must handle", async () => {
    const state = await createSession();
    expect((await call(`/session/${state.id}/close`, { method: "POST" })).status).toBe(200);
    const again = await call(`/session/${state.id}/close`, { method: "POST" });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ closed: true, missing: true });
  });

  test("serves no DELETE: a live session answers 405", async () => {
    const state = await createSession();
    expect((await call(`/session/${state.id}`, { method: "DELETE" })).status).toBe(405);
    expect(sessions.has(state.id)).toBe(true);
  });

  /**
   * A method this bridge does not serve on a session it does have is 405, not
   * 404 — otherwise a genuine gap (a route the backend speaks and this bridge
   * does not) is indistinguishable from a session that no longer exists.
   */
  test("an unsupported method on a live session is 405, not 404", async () => {
    const state = await createSession();
    expect((await call(`/session/${state.id}`, { method: "PUT" })).status).toBe(405);
    expect((await call(`/session/${state.id}/status`, { method: "POST" })).status).toBe(405);
  });
});

describe("response encoding", () => {
  /** Big enough to cross the 4KiB compression threshold. */
  async function largeTranscriptSession(): Promise<SessionState> {
    const state = await createSession();
    attachFake(state, {
      updates: [{ type: "text-delta", text: "x".repeat(8_192) }],
    });
    await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "hi", requestId: "r1" }),
    });
    await waitFor(() => state.status !== "running");
    return state;
  }

  test("compresses a large body for a client that asked for gzip", async () => {
    const state = await largeTranscriptSession();
    const response = await call(`/session/${state.id}`, {
      headers: { "accept-encoding": "gzip" },
    });
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(response.headers.get("vary")).toContain("Accept-Encoding");
    expect((await response.json()).messages).toHaveLength(2);
  });

  /**
   * This repository already has a hop that asks for `identity` on purpose, and
   * a body labelled `gzip` that the caller never asked for is one it hands to
   * `JSON.parse` as binary.
   */
  test("never compresses for a client that asked for identity", async () => {
    const state = await largeTranscriptSession();
    const response = await call(`/session/${state.id}`, {
      headers: { "accept-encoding": "identity" },
    });
    expect(response.headers.get("content-encoding")).toBeNull();
    expect((await response.json()).messages).toHaveLength(2);
  });

  test("honours an explicit gzip;q=0 over a permissive wildcard", async () => {
    const state = await largeTranscriptSession();
    const response = await call(`/session/${state.id}`, {
      headers: { "accept-encoding": "gzip;q=0, *" },
    });
    expect(response.headers.get("content-encoding")).toBeNull();
  });
});

describe("steering", () => {
  test("qualifies the no-touch dispatch route without a journal entry", async () => {
    const state = await createSession();
    const response = await call(
      `/session/${state.id}/steer/dispatch?requestId=orkestrator-steer-qualification`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ dispatch: "unknown" });
  });

  test("answers idle when no run can accept steering", async () => {
    const state = await createSession();
    const response = await call(`/session/${state.id}/steer`, {
      method: "POST",
      body: JSON.stringify({
        input: "focus on tests",
        requestId: "steer-idle",
        expectedRunId: "run-1",
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "idle" });
  });

  test("pins, delivers, and deduplicates a running steer", async () => {
    const state = await createSession();
    const steered: string[] = [];
    state.status = "running";
    state.activeRun = {
      id: "run-1",
      supports: (feature: string) => feature === "stream",
      steer: async (text: string) => {
        steered.push(text);
        return "complete_delivered";
      },
    } as SessionState["activeRun"];

    const accepted = await call(`/session/${state.id}/steer`, {
      method: "POST",
      body: JSON.stringify({
        input: "narrow the scope",
        requestId: "steer-1",
        expectedRunId: "run-1",
      }),
    });
    expect(accepted.status).toBe(202);
    expect(await accepted.json()).toEqual({ outcome: "applied", requestId: "steer-1" });
    expect(steered).toEqual(["narrow the scope"]);

    const duplicate = await call(`/session/${state.id}/steer`, {
      method: "POST",
      body: JSON.stringify({
        input: "narrow the scope",
        requestId: "steer-1",
        expectedRunId: "run-1",
      }),
    });
    expect(duplicate.status).toBe(202);
    expect(await duplicate.json()).toMatchObject({ outcome: "applied", duplicate: true });
    expect(steered).toEqual(["narrow the scope"]);

    const mismatch = await call(`/session/${state.id}/steer`, {
      method: "POST",
      body: JSON.stringify({
        input: "something else",
        requestId: "steer-2",
        expectedRunId: "run-old",
      }),
    });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ outcome: "mismatch" });

    expect(
      await (await call(`/session/${state.id}/steer/dispatch?requestId=steer-1`)).json(),
    ).toEqual({ dispatch: "dispatched" });
  });

  test("a steer the SDK queued as a follow-up is applied, never answered idle", async () => {
    // `@cursor/sdk` 1.4.1: the text is already queued, so an `idle` answer
    // would have the caller send it a second time.
    const state = await createSession();
    state.status = "running";
    state.activeRun = {
      id: "run-1",
      supports: (feature: string) => feature === "stream",
      steer: async () => ({ outcome: "queued" }),
    } as unknown as SessionState["activeRun"];

    const queued = await call(`/session/${state.id}/steer`, {
      method: "POST",
      body: JSON.stringify({
        input: "narrow the scope",
        requestId: "steer-queued",
        expectedRunId: "run-1",
      }),
    });
    expect(queued.status).toBe(202);
    expect(await queued.json()).toEqual({ outcome: "applied", requestId: "steer-queued" });
    expect(
      await (await call(`/session/${state.id}/steer/dispatch?requestId=steer-queued`)).json(),
    ).toEqual({ dispatch: "dispatched" });
  });
});

describe("routes the SDK has no surface for", () => {
  test("approvals and interactions answer empty rather than 404", async () => {
    const state = await createSession();
    expect(await (await call(`/session/${state.id}/approvals`)).json()).toMatchObject({
      approvals: [],
    });
    expect(await (await call(`/session/${state.id}/interactions`)).json()).toMatchObject({
      interactions: [],
    });
  });
});

describe("provider commands", () => {
  const unsupported = { catalogueVersion: 1, status: "unsupported", commands: [] };

  test("the session catalogue says unsupported and the legacy global route is retired", async () => {
    const state = await createSession();
    state.lastAccessed = 0;
    // `commands: []` is all an older backend reads; the envelope keeps a newer
    // one from mistaking "no SDK surface" for an authoritative empty list.
    expect((await call("/global/slash-commands")).status).toBe(404);
    expect(await (await call(`/session/${state.id}/commands`)).json()).toEqual(unsupported);
    const refresh = await call(`/session/${state.id}/commands/refresh`, { method: "POST" });
    expect(refresh.status).toBe(200);
    expect(await refresh.json()).toMatchObject({ outcome: "unsupported" });
    // Metadata reads never keep an idle agent attached.
    expect(state.lastAccessed).toBe(0);
  });

  test("an unknown session is answered in band, never 404", async () => {
    const commands = await call("/session/nope/commands");
    expect(commands.status).toBe(200);
    expect(await commands.json()).toEqual({
      catalogueVersion: 1,
      status: "missing",
      commands: [],
    });
    const refresh = await call("/session/nope/commands/refresh", { method: "POST" });
    expect(refresh.status).toBe(200);
    expect(await refresh.json()).toMatchObject({ outcome: "unsupported" });
  });

  test("a selected command is refused before anything is journaled or sent", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        prompt: "/review src",
        requestId: "command-1",
        allowProviderCommands: true,
        command: {
          id: "cursor:review",
          name: "/review",
          executionKind: "provider-prompt",
          arguments: "src",
        },
      }),
    });
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "Cursor exposes no provider commands",
      kind: "command-unavailable",
    });
    expect(agent.sends).toHaveLength(0);
    expect(state.promptJournal.has("command-1")).toBe(false);
    expect(state.messages).toEqual([]);
  });

  test("malformed command fields are caller errors", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    for (const body of [
      { prompt: "hello", allowProviderCommands: "no" },
      { prompt: "hello", command: { id: "x" } },
      {
        prompt: "/review",
        allowProviderCommands: false,
        command: { id: "x", name: "/x", executionKind: "provider-prompt", arguments: "" },
      },
    ]) {
      const response = await call(`/session/${state.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ ...body, requestId: "bad" }),
      });
      expect(response.status).toBe(400);
    }
    expect(agent.sends).toHaveLength(0);
    expect(state.promptJournal.has("bad")).toBe(false);
  });

  test("literal intent skips the local /steer reply and sends the text unchanged", async () => {
    const state = await createSession();
    const agent = attachFake(state);
    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({
        prompt: "/steer is a word in this workflow input",
        requestId: "literal-1",
        allowProviderCommands: false,
      }),
    });
    expect(response.status).toBe(202);
    await waitFor(() => agent.sends.length === 1);
    expect(JSON.stringify(agent.sends[0]?.message)).toContain(
      "/steer is a word in this workflow input",
    );
    expect(state.promptJournal.get("literal-1")?.local).toBeUndefined();
  });
});

/**
 * A backend from before the version-1 catalogue (#827, ff4026b4e) driving
 * this bridge. Its `HttpBridgeCatalogAdapter.slashCommands`
 * (`ff4026b4e^:apps/backend/src/core/http-bridge-catalog.ts`) read
 * `/session/:id/commands` and fell back to `/global/slash-commands` only on a
 * 404; it read nothing but `payload.commands`. The exact current bodies are
 * pinned in "provider commands" above; these assert the old reader's view.
 */
describe("mixed-version: old backend, current bridge", () => {
  const OLD_SOURCES = new Set([
    "builtin",
    "project",
    "user",
    "plugin",
    "skill",
    "template",
    "extension",
    "orkestrator",
  ]);

  /** The pre-#827 row projection, so a row that would read differently fails here. */
  function readAsOldBackend(payload: unknown): Array<{ name: string; source: string }> {
    const record = payload as { commands?: unknown } | null;
    if (!record || !Array.isArray(record.commands)) return [];
    return record.commands.flatMap((candidate: unknown) => {
      const row = (typeof candidate === "string" ? { name: candidate } : candidate) as Record<
        string,
        unknown
      > | null;
      if (!row || typeof row.name !== "string" || !row.name.trim()) return [];
      return [
        {
          name: row.name.startsWith("/") ? row.name : `/${row.name}`,
          source:
            typeof row.source === "string" && OLD_SOURCES.has(row.source) ? row.source : "unknown",
        },
      ];
    });
  }

  /** Every row keeps the legacy types; the envelope only adds top-level keys. */
  function expectOldReadable(body: Record<string, unknown>, extraKeys: string[]): void {
    expect(Array.isArray(body.commands)).toBe(true);
    for (const row of body.commands as unknown[]) {
      if (typeof row === "string") continue;
      const command = row as Record<string, unknown>;
      expect(typeof command.name === "string" && command.name.startsWith("/")).toBe(true);
      expect(OLD_SOURCES.has(String(command.source))).toBe(true);
      for (const field of ["description", "argumentHint"]) {
        if (field in command) expect(typeof command[field]).toBe("string");
      }
      if ("aliases" in command) {
        expect((command.aliases as unknown[]).every((alias) => typeof alias === "string")).toBe(
          true,
        );
      }
    }
    expect(Object.keys(body).sort()).toEqual(["commands", ...extraKeys].sort());
  }

  test("a held session's catalogue answers 200, so the old reader uses it and never falls back", async () => {
    const state = await createSession();
    const response = await call(`/session/${state.id}/commands`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expectOldReadable(body, ["catalogueVersion", "status"]);
    expect(readAsOldBackend(body)).toEqual([]);
  });

  test("an unknown session reads as an empty list in band instead of the old 404 and fallback", async () => {
    // Pre-#827 Cursor answered 404 "Session not found" here, so the old
    // backend fell back to `/global/slash-commands` (`{ commands: [] }`, now
    // retired). It stops at this 200 instead: the same empty list.
    const response = await call("/session/nope/commands");
    expect(response.status).toBe(200);
    const body = (await response.json()) as Record<string, unknown>;
    expectOldReadable(body, ["catalogueVersion", "status"]);
    expect(body.commands).toEqual([]);
    expect(readAsOldBackend(body)).toEqual([]);
  });

  test("the status snapshot keeps the legacy keys an old backend validates", async () => {
    // The old `interactiveSnapshot` (`ff4026b4e^:.../http-bridge-provider.ts`)
    // required status idle|running|error, an integer `revision` and a
    // composer with `models`/`modes` arrays; the old progressive reader took
    // `messageRevision`, else `revision`, as the provider revision.
    const state = await createSession();
    const read = async () =>
      (await (await call(`/session/${state.id}/status`)).json()) as Record<string, unknown>;
    const before = await read();
    expect(["idle", "running", "error"]).toContain(before.status as string);
    expect(Number.isSafeInteger(before.revision)).toBe(true);
    const composer = before.composer as Record<string, unknown>;
    expect(Array.isArray(composer.models)).toBe(true);
    expect(Array.isArray(composer.modes)).toBe(true);
    if (before.error !== undefined) expect(typeof before.error).toBe("string");
    // Cursor tracks no command inventory, so it publishes no `commandRevision`
    // (optional by contract: docs/architecture/native-agent-commands.md "Push
    // freshness"), and nothing shadows the old reader's revision either.
    expect(before).not.toHaveProperty("commandRevision");
    expect(before).not.toHaveProperty("messageRevision");

    // A catalogue read or refresh moves no revision the old reader consumes.
    await call(`/session/${state.id}/commands`);
    await call(`/session/${state.id}/commands/refresh`, { method: "POST" });
    const after = await read();
    expect(after.revision).toBe(before.revision);
    expect(after.status).toBe(before.status);
  });

  test("a prompt without the command fields is sent as text, as it always was", async () => {
    // An old backend never sends `allowProviderCommands` or `command`; absent
    // means "interpret" (`readBridgePromptCommandFields`). Cursor interprets
    // only the application `/steer` (pinned by "answers an idle /steer
    // locally" above); any other slash text reaches the SDK verbatim.
    const state = await createSession();
    let release = () => undefined as void;
    const agent = attachFake(state, {
      hold: new Promise<void>((resolve) => (release = () => resolve())),
    });
    const response = await call(`/session/${state.id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ prompt: "/review src", requestId: "old-backend-1" }),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ accepted: true });
    // The send is awaited before the 202, so nothing here needs to wait.
    expect(agent.sends).toHaveLength(1);
    expect(JSON.stringify(agent.sends[0]?.message)).toContain("/review src");
    expect(state.promptJournal.get("old-backend-1")?.local).toBeUndefined();
    release();
  });
});

async function waitFor(condition: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the bridge to settle");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/**
 * Drive a retry through production `ensureAgent` instead of assigning
 * `state.agent` by hand. Resume is the path that keeps conversation continuity
 * after a refused send; create would start a new one.
 */
function stubEnsureAgentResume(replacement: FakeAgent): { restore: () => void; resumed: string[] } {
  const previousApiKey = process.env.CURSOR_API_KEY;
  process.env.CURSOR_API_KEY = previousApiKey?.trim() ? previousApiKey : "retry-test-key";
  resetPlanAccountWindowsForTests();
  const resumed: string[] = [];
  const restoreRuntime = useCursorSdkRuntimeForTests({
    configureStore: () => undefined,
    createPlatform: (async () => ({
      prewarmLocalWorkspace: async () => async () => undefined,
    })) as unknown as typeof import("@cursor/sdk").createAgentPlatform,
  });
  const restoreAgent = useCursorAgentForTests({
    resume: async (agentId: string) => {
      resumed.push(agentId);
      return replacement;
    },
    create: async () => {
      throw new Error("retry must resume the persisted conversation, not create");
    },
  } as Parameters<typeof useCursorAgentForTests>[0]);
  return {
    resumed,
    restore() {
      restoreAgent();
      restoreRuntime();
      if (previousApiKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = previousApiKey;
    },
  };
}

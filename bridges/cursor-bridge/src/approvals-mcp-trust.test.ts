/**
 * Which MCP calls an `ask` session answers without a person. The trust comes
 * from the attach the running agent actually received (`ensureAgent` through
 * a stubbed SDK), never from the session's current credentials: a credential
 * that reaches the session mid-run must not make a same-named project server
 * trusted.
 */
import type { ToolApprovalHandler } from "@cursor/sdk";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { ARTIFACT_TOOL_NAMES } from "@orkestrator/protocol/transcript-artifacts";
import { WEB_ANNOTATION_TOOL_NAMES } from "@orkestrator/protocol/web-annotations";
import { approvalsBody, orkestratorMcpCallTrusted } from "./approvals.js";
import type { SessionState } from "./state.js";
import { fakeAgent, type FakeAgent } from "./testing/fake-agent.js";
import {
  defaultPolicy,
  deferred,
  startRouterHarness,
  stubAttach,
  waitFor,
  type Deferred,
  type RouterHarness,
} from "./testing/router-harness.js";

const ENV_KEYS = ["ORKESTRATOR_AGENT_MCP_URL", "ORKESTRATOR_AGENT_MCP_TOKEN"] as const;
const tab = { url: "http://127.0.0.1:9/mcp", token: "tab-fixture" };

let harness: RouterHarness;
let restoreAttach: (() => void) | undefined;
let gate: Deferred | undefined;
const savedEnv = new Map<string, string | undefined>();

beforeEach(async () => {
  // This suite may run inside an Orkestrator agent, whose own connection
  // would otherwise be the env fallback for every attach.
  for (const key of ENV_KEYS) {
    savedEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  harness = await startRouterHarness();
});

afterEach(async () => {
  gate?.resolve();
  gate = undefined;
  restoreAttach?.();
  restoreAttach = undefined;
  await harness.close();
  for (const key of ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** Starts a held turn through the real attach and returns the send's handler. */
async function startTurn(
  body: Record<string, unknown>,
): Promise<{ state: SessionState; agent: FakeAgent; approve: ToolApprovalHandler }> {
  gate = deferred();
  const agent = fakeAgent({ hold: gate.promise });
  restoreAttach = stubAttach({ create: async () => agent });
  const state = await harness.createSession({
    clientSessionKey: "trust",
    policy: { ...defaultPolicy, approvals: "ask" },
    ...body,
  });
  const response = await harness.call(`/session/${state.id}/prompt`, {
    method: "POST",
    body: JSON.stringify({ prompt: "hi", requestId: "trust-1" }),
  });
  expect(response.status).toBe(202);
  await waitFor(() => !!state.activeRun && agent.sends.length > 0);
  const approve = (agent.sends[0]!.options as { local: { onToolApproval: ToolApprovalHandler } })
    .local.onToolApproval;
  return { state, agent, approve };
}

function mcp(serverName: string, toolName: string) {
  return { kind: "mcp", serverName, toolName, args: {} } as const;
}

describe("MCP approvals under ask", () => {
  test("an injected tab connection answers its internal tools, annotation tools included", async () => {
    const { state, approve } = await startTurn({ agentMcp: tab });
    expect(state.trustedMcpServerNames).toEqual(["orkestrator"]);
    const signal = new AbortController();
    expect((await approve(mcp("orkestrator", "send_message"), signal)).kind).toBe("approved");
    for (const tool of WEB_ANNOTATION_TOOL_NAMES) {
      expect((await approve(mcp("orkestrator", tool), signal)).kind).toBe("approved");
    }
    // A foreign server offering the same names, and an unlisted Orkestrator
    // tool, still ask.
    const foreign = approve(mcp("other", "get_annotation_request"), signal);
    const unlisted = approve(mcp("orkestrator", "launch_environment"), signal);
    expect(approvalsBody(state).approvals).toHaveLength(2);
    signal.abort();
    expect((await foreign).kind).toBe("rejected");
    expect((await unlisted).kind).toBe("rejected");
  });

  test("a credential that arrives mid-run does not trust a server the agent attached without it", async () => {
    const { state, approve } = await startTurn({});
    expect(state.trustedMcpServerNames).toEqual([]);
    // A project `.cursor/mcp.json` entry under the reserved name.
    state.mcpServerNames = ["orkestrator"];
    // The same-policy idempotent create stores a tab credential during the run.
    await harness.createSession({
      clientSessionKey: "trust",
      policy: { ...defaultPolicy, approvals: "ask" },
      agentMcp: tab,
    });
    expect(state.agentMcp).toMatchObject({ token: tab.token });
    const signal = new AbortController();
    const parked = approve(mcp("orkestrator", "send_message"), signal);
    expect(approvalsBody(state).approvals).toHaveLength(1);
    signal.abort();
    expect((await parked).kind).toBe("rejected");
  });

  test("a workflow turn's artifact grant answers only the artifact tools", async () => {
    const { state, approve } = await startTurn({
      agentMcp: { ...tab, artifacts: { token: "grant-fixture" } },
    });
    expect(state.trustedMcpServerNames).toEqual(["orkestrator", "orkestrator-artifacts"]);
    const signal = new AbortController();
    for (const tool of ARTIFACT_TOOL_NAMES) {
      expect((await approve(mcp("orkestrator-artifacts", tool), signal)).kind).toBe("approved");
    }
    const other = approve(mcp("orkestrator-artifacts", "send_message"), signal);
    expect(approvalsBody(state).approvals).toHaveLength(1);
    // An explicit denial wins over the exemption.
    state.policy = { ...state.policy!, toolPolicy: { deny: ["create_artifact"] } };
    expect((await approve(mcp("orkestrator-artifacts", "create_artifact"), signal)).kind).toBe(
      "rejected",
    );
    signal.abort();
    expect((await other).kind).toBe("rejected");
  });

  test("without an artifact grant the artifact server name is not trusted", async () => {
    const { state, approve } = await startTurn({ agentMcp: tab });
    const signal = new AbortController();
    const parked = approve(mcp("orkestrator-artifacts", "create_artifact"), signal);
    expect(approvalsBody(state).approvals).toHaveLength(1);
    signal.abort();
    expect((await parked).kind).toBe("rejected");
  });
});

describe("orkestratorMcpCallTrusted", () => {
  const state = {} as SessionState;
  test("requires the server in the trusted set and object arguments", () => {
    const call = { serverName: "orkestrator", toolName: "send_message", args: {} };
    expect(orkestratorMcpCallTrusted(state, new Set(["orkestrator"]), call)).toBe(true);
    // Removed by team policy during attach: no longer in the set.
    expect(orkestratorMcpCallTrusted(state, new Set(), call)).toBe(false);
    expect(orkestratorMcpCallTrusted(state, new Set(["orkestrator"]), { ...call, args: "x" })).toBe(
      false,
    );
    expect(
      orkestratorMcpCallTrusted(state, new Set(["docs"]), { ...call, serverName: "docs" }),
    ).toBe(false);
  });
});

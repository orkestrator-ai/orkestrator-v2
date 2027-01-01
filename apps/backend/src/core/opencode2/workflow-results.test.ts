import { afterEach, describe, expect, test } from "bun:test";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import {
  PromptRejectedError,
  ProviderDispatchPreparationError,
} from "../agent-provider-contract.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import {
  OPENCODE2_LINEAR_FILES_MCP_PREFIX,
  OPENCODE2_RESULT_MCP_PREFIX,
  openCode2SessionMcpServer,
  openCode2TabMcpServer,
} from "./permissions.js";
import type { OpenCode2Client } from "./client.js";
import { OPENCODE_REVIEW_SHELL_MARKER } from "./policy-rules.js";
import { OpenCode2Provider } from "./provider.js";
import type { OpenCode2PermissionRule } from "./types.js";

let server: FakeOpenCode2Server | undefined;
let provider: OpenCode2Provider | undefined;
afterEach(async () => {
  await provider?.dispose();
  server?.stop();
  provider = undefined;
  server = undefined;
});

function setup() {
  server = new FakeOpenCode2Server();
  provider = new OpenCode2Provider(server.client(), {
    monitorEvents: false,
    stopSettleMs: 250,
    mcp: { connectTimeoutMs: 50, sleep: () => Bun.sleep(1) },
  });
  return { server, provider };
}

const POLICY: NativeAgentExecutionPolicy = resolveNativeAgentExecutionPolicy(
  { environmentType: "local", networkAccessMode: "full" },
  "automated-review",
);
const RESULT = {
  url: "http://127.0.0.1:9/mcp",
  token: "attempt-secret",
  sessionBound: true as const,
  sessionToken: (sessionId: string) => `attempt-secret-for-${sessionId}`,
};
const resultServer = (id: string) => openCode2SessionMcpServer(OPENCODE2_RESULT_MCP_PREFIX, id);

function rulesOf(server: FakeOpenCode2Server, id: string) {
  return (server.sessions.get(id)!.rules ?? []) as OpenCode2PermissionRule[];
}

function denies(rules: readonly OpenCode2PermissionRule[], action: string) {
  return rules.some((rule) => rule.action === action && rule.effect === "deny");
}

function owner(server: FakeOpenCode2Server, id: string) {
  return (server.sessions.get(id)!.metadata?.orkestrator as { turn?: unknown } | undefined)?.turn;
}

describe("Orkestrator MCP connections", () => {
  test("a tab's connection is its session's own server, re-registered when the token rotates", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "tab");
    const name = openCode2TabMcpServer(id);
    await provider.send(id, "hi", {
      requestId: "r1",
      agentMcp: { url: "http://127.0.0.1:9/mcp", token: "t1" },
    });
    expect(server.mcp.get(name)?.config).toEqual({
      type: "remote",
      url: "http://127.0.0.1:9/mcp",
      headers: { Authorization: "Bearer t1" },
      oauth: false,
      codemode: false,
      timeout: { startup: 5_000, catalog: 5_000 },
    });
    // Its own server is allowed for this session; every other tab's is not.
    const rules = rulesOf(server, id);
    expect(rules.at(-1)).toEqual({ action: `${name}_*`, resource: "*", effect: "allow" });
    expect(denies(rules, "orkestrator_tab_*")).toBe(true);

    const puts = () =>
      server.calls.filter((call) => call.method === "PUT" && call.path.includes("/mcp/")).length;
    server.finishRun(id);
    await provider.send(id, "again", {
      requestId: "r2",
      agentMcp: { url: "http://127.0.0.1:9/mcp", token: "t1" },
    });
    expect(puts()).toBe(1);
    server.finishRun(id);
    await provider.send(id, "rotated", {
      requestId: "r3",
      agentMcp: { url: "http://127.0.0.1:9/mcp", token: "t2" },
    });
    expect(puts()).toBe(2);
    expect((server.mcp.get(name)!.config as { headers: unknown }).headers).toEqual({
      Authorization: "Bearer t2",
    });

    // Closing the tab removes its server, so the credential stops being presented.
    await provider.closeSession(id);
    expect(server.mcp.has(name)).toBe(false);
  });

  test("a server that does not connect refuses the turn before anything is sent", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "tab");
    server.mcpAddStatus = "failed";
    const error = await provider
      .send(id, "hi", { requestId: "r1", agentMcp: { url: "http://x/mcp", token: "secret-t" } })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderDispatchPreparationError);
    expect(String((error as Error).message)).not.toContain("secret-t");
    expect(server.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false);
  });

  test("the user's servers are listed and toggled; Orkestrator's are not offered", async () => {
    const { server, provider } = setup();
    server.mcp.set("github", { config: {}, status: "connected" });
    server.mcp.set("docs", { config: {}, status: "disabled" });
    server.mcp.set("orkestrator_workflow_result", { config: {}, status: "connected" });
    server.mcp.set(openCode2TabMcpServer("ses_x"), { config: {}, status: "connected" });
    expect(await provider.mcpServers()).toEqual([
      { id: "github", name: "github", status: "connected", actions: ["disable"] },
      { id: "docs", name: "docs", status: "disabled", actions: ["enable", "reconnect"] },
    ]);
    await provider.mcpServerAction("ses_x", "github", "disable");
    expect(server.mcp.get("github")?.status).toBe("disabled");
    await provider.mcpServerAction("ses_x", "docs", "enable");
    expect(server.mcp.get("docs")?.status).toBe("connected");
    await expect(
      provider.mcpServerAction("ses_x", "orkestrator_workflow_result", "disable"),
    ).rejects.toThrow("managed by Orkestrator");
  });
});

describe("read-only turns", () => {
  test("are granted before the prompt and restored once the run settles", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r", { policy: POLICY });
    await provider.send(id, "look", { requestId: "ro-1", readOnly: true });
    const promptAt = server.calls.findIndex((call) => call.path.endsWith("/prompt"));
    const grantAt = server.calls.findLastIndex(
      (call, index) => index < promptAt && call.method === "PATCH",
    );
    expect(grantAt).toBeGreaterThan(-1);
    for (const action of ["edit", "shell", "subagent", "webfetch"]) {
      expect(denies(rulesOf(server, id), action)).toBe(true);
    }
    expect(owner(server, id)).toEqual({ version: 1, requestId: "ro-1", settled: false });

    // Still running: the grant stays.
    expect(await provider.settleTurn(id, "ro-1")).toBe(false);
    server.finishRun(id);
    expect(await provider.settleTurn(id, "ro-1")).toBe(true);
    expect(denies(rulesOf(server, id), "edit")).toBe(false);
    expect(owner(server, id)).toEqual({ version: 1, requestId: "ro-1", settled: true });
    // The base policy rules are back.
    expect(rulesOf(server, id)[0]).toEqual({ action: "*", resource: "*", effect: "allow" });
  });

  test("an ordinary turn holds no grant but is not settled while its run is going", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "b");
    await provider.send(id, "work", { requestId: "plain" });
    expect(await provider.settleTurn(id, "plain")).toBe(false);
    server.finishRun(id);
    expect(await provider.settleTurn(id, "plain")).toBe(true);
    // A request the history does not hold, and no grant: nothing to wait for.
    expect(await provider.settleTurn(id, "unknown")).toBe(true);
  });

  test("an older request cannot settle a newer request's grant", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r", { policy: POLICY });
    await provider.send(id, "one", { requestId: "old", readOnly: true });
    server.finishRun(id);
    await provider.send(id, "two", { requestId: "new", readOnly: true });
    expect(await provider.settleTurn(id, "old")).toBe(true);
    expect(owner(server, id)).toEqual({ version: 1, requestId: "new", settled: false });
    expect(denies(rulesOf(server, id), "edit")).toBe(true);
  });

  test("a grant that did not persist sends nothing and reports the request absent", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r", { policy: POLICY });
    server.dropNextSessionUpdate = true;
    await expect(
      provider.send(id, "look", { requestId: "ro-x", readOnly: true }),
    ).rejects.toBeInstanceOf(ProviderDispatchPreparationError);
    expect(server.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false);
    expect(await provider.dispatchStatus(id, "ro-x")).toBe("absent");
  });

  test("a refused prompt restores the grant at once", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r", { policy: POLICY });
    server.failNextPrompt = { status: 400, body: { _tag: "InvalidRequestError", message: "no" } };
    await expect(
      provider.send(id, "look", { requestId: "ro-2", readOnly: true }),
    ).rejects.toBeInstanceOf(PromptRejectedError);
    expect(denies(rulesOf(server, id), "edit")).toBe(false);
    expect(owner(server, id)).toEqual({ version: 1, requestId: "ro-2", settled: true });
  });

  test("abort settles whichever turn holds the grant", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r", { policy: POLICY });
    await provider.send(id, "look", { requestId: "ro-3", readOnly: true });
    await provider.abort(id);
    expect(denies(rulesOf(server, id), "edit")).toBe(false);
    expect(owner(server, id)).toEqual({ version: 1, requestId: "ro-3", settled: true });
  });

  test("a reviewer's constrained shell applies only to a session marked as a reviewer", async () => {
    const { server, provider } = setup();
    const reviewer = await provider.createSession("review", "r", {
      policy: POLICY,
      reviewerSession: true,
    });
    const plain = await provider.createSession("review", "p", { policy: POLICY });
    for (const id of [reviewer, plain]) {
      await provider.send(id, "look", {
        requestId: `rv-${id}`,
        readOnly: true,
        reviewShellPolicy: POLICY,
      });
    }
    const shellAllows = (id: string) =>
      rulesOf(server, id).some(
        (rule) =>
          rule.action === "shell" && rule.resource === "git status *" && rule.effect === "allow",
      );
    expect(shellAllows(reviewer)).toBe(true);
    expect(shellAllows(plain)).toBe(false);
    expect(denies(rulesOf(server, plain), "shell")).toBe(true);
  });
});

describe("workflow results", () => {
  test("a result turn registers its session's own server and grants its tool for the turn", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r", { policy: POLICY });
    const other = await provider.createSession("review", "o", { policy: POLICY });
    const name = resultServer(id);
    await provider.prepareDispatch(id, {
      agentMcp: RESULT,
      workflowResultTool: "submit_review_report",
    });
    // The credential is the attempt's, signed for the session it is for.
    const config = server.mcp.get(name)?.config;
    expect(config).toMatchObject({ url: RESULT.url });
    expect((config as { headers?: unknown }).headers).toEqual({
      Authorization: `Bearer ${RESULT.sessionToken(id)}`,
    });
    await provider.send(id, "review it", {
      requestId: "wr-1",
      readOnly: true,
      agentMcp: RESULT,
      workflowResultTool: "submit_review_report",
    });
    const last = (session: string, action: string) =>
      rulesOf(server, session).findLast((rule) => rule.action === action)?.effect;
    expect(last(id, `${name}_submit_review_report`)).toBe("allow");
    expect(last(id, `${name}_submit_address_findings_result`)).toBeUndefined();
    expect(last(id, "orkestrator_wr_*")).toBe("deny");
    expect(last(other, `${name}_submit_review_report`)).toBeUndefined();
    expect(last(other, "orkestrator_wr_*")).toBe("deny");

    server.finishRun(id);
    expect(await provider.settleTurn(id, "wr-1")).toBe(true);
    expect(last(id, `${name}_submit_review_report`)).toBeUndefined();
    expect(last(id, "orkestrator_wr_*")).toBe("deny");

    // A turn without a result does not keep the last attempt's credential around.
    await provider.send(id, "thanks", { requestId: "plain" });
    expect(server.mcp.has(name)).toBe(false);
  });

  test("each attempt's credential replaces the last one's, and a graph step gets its ports' tools", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("graph", "g");
    const name = resultServer(id);
    const send = (requestId: string, token: string) =>
      provider.send(id, "work", {
        requestId,
        agentMcp: { ...RESULT, token, sessionToken: () => token },
        workflowResultTool: "submit_brief",
        workflowResultKey: "key-a",
        workflowResultSlots: [
          { tool: "submit_brief", resultKey: "key-a" },
          { tool: "submit_risks", resultKey: "key-b" },
        ],
        workflowResultExtraTools: ["ask_human"],
      });
    await send("g-1", "attempt-1");
    const allowed = rulesOf(server, id)
      .filter((rule) => rule.effect === "allow")
      .map((rule) => rule.action);
    for (const tool of ["submit_brief", "validate_brief", "submit_risks", "ask_human"])
      expect(allowed).toContain(`${name}_${tool}`);
    expect(allowed).not.toContain(`${name}_read_artifact`);
    server.finishRun(id);
    await provider.settleTurn(id, "g-1");
    await send("g-2", "attempt-2");
    expect(server.mcp.get(name)?.config).toMatchObject({
      headers: { Authorization: "Bearer attempt-2" },
    });
  });

  test("a writable result turn registers its own Linear server with the signed attempt", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "b");
    const name = openCode2SessionMcpServer(OPENCODE2_LINEAR_FILES_MCP_PREFIX, id);
    const call = `${name}_download_linear_files`;
    await provider.send(id, "build it", {
      requestId: "wr-build",
      agentMcp: RESULT,
      workflowResultTool: "submit_review_preparation",
    });
    expect(server.mcp.get(name)?.config).toMatchObject({
      url: new URL("/linear-file-workflow-mcp", RESULT.url).href,
      headers: { Authorization: `Bearer ${RESULT.sessionToken(id)}` },
    });
    expect(rulesOf(server, id).findLast((rule) => rule.action === call)?.effect).toBe("allow");

    server.finishRun(id);
    expect(await provider.settleTurn(id, "wr-build")).toBe(true);
    expect(rulesOf(server, id).some((rule) => rule.action === call)).toBe(false);
    await provider.send(id, "continue", { requestId: "plain" });
    expect(server.mcp.has(name)).toBe(false);
  });

  test("an incomplete result configuration is refused before anything is sent", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "r");
    await expect(
      provider.send(id, "x", { requestId: "w", workflowResultTool: "submit_review_report" }),
    ).rejects.toBeInstanceOf(ProviderDispatchPreparationError);
    await expect(
      provider.send(id, "x", {
        requestId: "w2",
        agentMcp: RESULT,
        workflowResultTool: "not_a_tool",
      }),
    ).rejects.toBeInstanceOf(ProviderDispatchPreparationError);
    expect(server.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false);
  });
});

describe("structured output", () => {
  test("asks for one final JSON value and reads it once the run settles", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("plan", "p");
    await provider.send(id, "plan it", { requestId: "s-1", schema: { type: "object" } });
    const prompt = server.calls.find((call) => call.path.endsWith("/prompt"))!;
    expect(String((prompt.body as { text: string }).text)).toContain("## Required OpenCode output");
    expect(await provider.structured(id, "s-1")).toBeNull();
    server.finishRun(id, "succeeded", '{"steps":2}');
    expect(await provider.structured(id, "s-1")).toEqual({
      ok: true,
      provider: "opencode",
      requestId: "s-1",
      value: { steps: 2 },
    });
  });

  test("a malformed answer and a failed run are typed failures", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("plan", "p");
    await provider.send(id, "a", { requestId: "s-2", schema: { type: "object" } });
    server.finishRun(id, "succeeded", "not json");
    expect(await provider.structured(id, "s-2")).toMatchObject({
      ok: false,
      error: { code: "malformed_output" },
    });
    await provider.send(id, "b", { requestId: "s-3", schema: { type: "object" } });
    server.finishRun(id, "failed");
    expect(await provider.structured(id, "s-3")).toMatchObject({
      ok: false,
      error: { code: "provider_error" },
    });
  });

  test("a turn cannot ask for both a result tool and structured output", async () => {
    const { provider } = setup();
    const id = await provider.createSession("plan", "p");
    await expect(
      provider.send(id, "a", {
        requestId: "s-4",
        schema: { type: "object" },
        agentMcp: RESULT,
        workflowResultTool: "submit_review_report",
      }),
    ).rejects.toBeInstanceOf(ProviderDispatchPreparationError);
  });
});

test("an auto-approved reviewer retains its current user MCP selection", async () => {
  const { server, provider } = setup();
  const policy: NativeAgentExecutionPolicy = {
    ...POLICY,
    approvals: "auto-approve",
    capabilityPolicy: { deny: [], userMcpServers: ["docs"] },
  };
  server.mcp.set("docs", { config: {}, status: "connected" });
  server.mcp.set("linear", { config: {}, status: "connected" });
  const id = await provider.createSession("review", "r", { policy, reviewerSession: true });
  server.mcp.set("extra", { config: {}, status: "connected" });
  await provider.send(id, "review", {
    requestId: "review-mcp",
    readOnly: true,
    reviewShellPolicy: policy,
  });
  const effect = (name: string) =>
    rulesOf(server, id).findLast((rule) => rule.action === name)?.effect;
  expect(effect("linear_*")).toBe("deny");
  expect(effect("extra_*")).toBe("deny");
  expect(effect("docs_*")).toBe("allow");
});

test("a reviewer's shell is granted only where its guard is active", async () => {
  const { server, provider } = setup();
  const [builtin, guard] = server.plugins;
  const { OpenCode2TurnGrants } = await import("./turn-grants.js");
  const begin = async (
    turn: { readOnly?: boolean; reviewShellPolicy?: NativeAgentExecutionPolicy },
    awaitPlugins?: OpenCode2Client["awaitPlugins"],
  ) => {
    const id = await provider.createSession("review", "r", {
      policy: POLICY,
      reviewerSession: true,
    });
    const before = structuredClone(rulesOf(server, id));
    const client = server.client();
    if (awaitPlugins) client.awaitPlugins = awaitPlugins;
    const error = await new OpenCode2TurnGrants(client).begin(id, { requestId: "r", ...turn }).then(
      () => undefined,
      (caught: unknown) => caught,
    );
    const marked = rulesOf(server, id).some((rule) => rule.action === OPENCODE_REVIEW_SHELL_MARKER);
    return { error, marked, unchanged: Bun.deepEquals(rulesOf(server, id), before) };
  };
  const reviewer = { readOnly: true, reviewShellPolicy: POLICY };
  expect(await begin(reviewer)).toMatchObject({ error: undefined, marked: true });

  const refused = async (state: string, awaitPlugins?: OpenCode2Client["awaitPlugins"]) => {
    const outcome = await begin(reviewer, awaitPlugins);
    expect(outcome.error).toBeInstanceOf(ProviderDispatchPreparationError);
    expect((outcome.error as Error).message).toContain(`guard is not active (${state})`);
    expect(outcome).toMatchObject({ marked: false, unchanged: true });
  };
  server.plugins = [builtin!];
  await refused("missing");
  server.plugins = [builtin!, { ...guard, state: { status: "failed" } }];
  await refused("failed");
  await refused("timeout", async () => "timeout");
  const unreadable = await begin(reviewer, async () => Promise.reject(new Error("unreachable")));
  expect(unreadable.error).toBeInstanceOf(ProviderDispatchPreparationError);
  expect(unreadable.unchanged).toBe(true);

  // A turn without the reviewer's shell does not need the guard.
  expect(await begin({ readOnly: true })).toMatchObject({ error: undefined, marked: false });
  const noShell = { ...POLICY, toolPolicy: { deny: ["bash"] } };
  expect(await begin({ readOnly: true, reviewShellPolicy: noShell })).toMatchObject({
    error: undefined,
    marked: false,
  });
});

test("a reviewer refuses dispatch when its current MCP inventory cannot be validated", async () => {
  const { server, provider } = setup();
  const policy: NativeAgentExecutionPolicy = {
    ...POLICY,
    capabilityPolicy: { deny: [], userMcpServers: ["docs"] },
  };
  const id = await provider.createSession("review", "r", { policy, reviewerSession: true });
  const client = server.client();
  client.listMcpServers = async () => {
    throw new Error("unreadable inventory");
  };
  const { OpenCode2TurnGrants } = await import("./turn-grants.js");
  await expect(
    new OpenCode2TurnGrants(client).begin(id, {
      requestId: "refused",
      readOnly: true,
      reviewShellPolicy: policy,
    }),
  ).rejects.toBeInstanceOf(ProviderDispatchPreparationError);
  expect(server.calls.some((call) => call.path.endsWith("/prompt"))).toBe(false);
});

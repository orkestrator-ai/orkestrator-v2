import { afterEach, expect, test } from "bun:test";
import type { ShellExchange } from "@orkestrator/protocol/contract/domains/nodes";
import { AgentToolsServer } from "../agent-tools.js";
import { addEnvironment } from "../native-agent/service-projection-test-support.js";
import { readStoredValue } from "../storage/test-support.js";
import { caller, clean, pair, policy, request, stopPairs } from "./remote-access-test-support.js";
import { grantAdmits } from "./workspace-grant-test-support.js";
import { isNodeRoutingExcludedCommand } from "./node-routing.js";

afterEach(stopPairs);

test("both endpoints default off, either override vetoes always, stale settings and unsupported peers fail closed", async () => {
  const { source, target, commands } = await pair();
  expect((await source.view()).mode).toBe("off");
  expect((await target.view()).mode).toBe("off");
  expect((await source.tool(caller, request)).error).toContain("source");
  await policy(source, "always");
  expect((await source.tool(caller, request)).error).toContain("No Orkestrator shell");
  await policy(target, "always", ["bk_desk"]);
  expect((await source.tool(caller, request)).error).toContain("disabled");
  await policy(target, "always");
  await policy(source, "always", ["bk_leaf"]);
  expect((await source.tool(caller, request)).error).toContain("disabled");
  await policy(source, "always");
  await expect(
    source.manage(
      { nodeId: "bk_desk", action: "policy", mode: "off", disabled: [], revision: 0 },
      { desktop: true },
    ),
  ).rejects.toThrow();
  commands.delete("remote_shell_exchange");
  expect((await source.tool(caller, request)).error).toContain("Unsupported peer");
});
test("trusted approval cannot be reused, crossed between tabs, self-approved, or consumed after denial or expiry", async () => {
  const { source, target, link, decide, advance } = await pair();
  await policy(source, "always");
  await policy(target, "ask");
  const pending = async () => {
    const reply = await source.tool(caller, request);
    expect(reply.state).toBe("pending");
    const row = (await source.view(true)).sessions[0]!;
    expect(row.purpose).toBe(request.purpose);
    expect(row.scope).toContain("uid");
    return row.id;
  };
  const denied = await pending();
  await decide(denied, "deny");
  await expect(decide(denied)).rejects.toThrow();
  const expired = await pending();
  advance(91000);
  await expect(decide(expired)).rejects.toThrow();
  await source.sweep();
  await target.sweep();
  const id = await pending();
  await expect(
    source.manage({ nodeId: "bk_wrong", action: "approve", id }, { desktop: true }),
  ).rejects.toThrow();
  expect(
    (
      await source.tool(
        { ...caller, tabId: "tab-2", conversation: "test-tab-2" },
        { action: "read", id },
      )
    ).error,
  ).toBeDefined();
  const results = await Promise.allSettled([decide(id), decide(id)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await target.view()).sessions).toHaveLength(1);
  expect((await source.view(true)).sessions).toHaveLength(0);
  expect((await source.view()).sessions[0]?.purpose).toBeUndefined();
  expect(
    (
      await source.tool(
        { ...caller, tabId: "tab-2", conversation: "test-tab-2" },
        { action: "write", id, input: "ignored" },
      )
    ).error,
  ).toBeDefined();
  await expect(decide(id)).rejects.toThrow();
  const who = { sourceId: "bk_desk", targetId: "bk_leaf", agent: "agent-1" };
  const call = (args: ShellExchange) =>
    link.invoke<{ state: string; id: string }>("remote_shell_exchange", args);
  expect((await target.exchange({ ...who, action: "request", ask: false })).state).toBe("refused");
  const leaf = await call({ ...who, action: "request", ask: false });
  const approval = { ...who, id: leaf.id, action: "approve" } as const;
  for (const mismatch of [{ agent: "other" }, { targetId: "bk_other" }, { sourceId: "bk_other" }])
    expect((await call({ ...approval, ...mismatch })).state).toBe("refused");
  expect((await call(approval)).state).toBe("open");
  expect((await call(approval)).state).toBe("refused");
  await decide(id, "terminate");
});
test("source approval, policy tightening, disconnection, unrenewed lease and absolute expiry revoke shells", async () => {
  const { source, target, link, advance, decide } = await pair();
  await policy(target, "always");
  await policy(source, "ask");
  const pending = await source.tool(caller, request);
  expect(pending.state).toBe("pending");
  await decide(String(pending.id));
  await policy(target, "ask");
  expect((await target.view()).sessions).toHaveLength(0);
  await source.sweep();
  expect((await source.view()).sessions).toHaveLength(0);
  await policy(source, "always");
  await policy(target, "always");
  const launch = async () => expect((await source.tool(caller, request)).state).toBe("open");
  await launch();
  await policy(source, "always", ["bk_leaf"]);
  expect((await source.view()).sessions).toHaveLength(0);
  await policy(source, "always");
  await launch();
  advance(16000);
  await target.sweep();
  expect((await target.view()).sessions).toHaveLength(0);
  await source.sweep();
  await launch();
  advance(31 * 60000);
  await source.sweep();
  await target.sweep();
  expect((await source.view()).sessions).toHaveLength(0);
  await launch();
  link.stop();
  await source.sweep();
  expect((await source.view()).sessions).toHaveLength(0);
  advance(16000);
  await target.sweep();
  expect((await target.view()).sessions).toHaveLength(0);
});
test("agent MCP through authenticated node invokes to a real PTY, interrupt, close, metadata-only audit", async () => {
  const { local, remote, source, target, gatewayUrl } = await pair();
  await policy(source, "always");
  await policy(target, "always");
  const server = new AgentToolsServer(local, "127.0.0.1");
  server.setRemoteAccess(source);
  await server.start(0);
  clean.push(() => server.stop());
  const { url, token, readOnlyToken } = server.connection(
    "env-1",
    "project-1",
    "host",
    "tab-1",
    undefined,
    "test-tab-1",
  );
  async function call(args: Record<string, unknown>, name = "remote_shell", credential = token) {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + credential,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    const body = await res.text();
    const data = JSON.parse(
      body.startsWith("{")
        ? body
        : body
            .split("\n")
            .find((line) => line.startsWith("data: "))!
            .slice(6),
    );
    return data.result?.structuredContent as
      { state: string; id: string; output: string } | undefined;
  }
  for (const key of ["get_remote_access", "manage_remote_access", "remote_shell_exchange"]) {
    expect(grantAdmits(key)).toBe(false);
    const args = { action: "approve" };
    // Directly, and routed to another node; with an agent's credential, or none.
    for (const body of [
      { command: key, args },
      { command: "invoke_on_node", args: { nodeId: "bk_leaf", command: key, args } },
    ])
      for (const credential of [token, readOnlyToken, undefined]) {
        const attempt = await fetch(gatewayUrl, {
          method: "POST",
          headers: {
            ...(credential ? { authorization: "Bearer " + credential } : {}),
            "content-type": "application/json",
          },
          body: JSON.stringify(body),
        });
        expect(attempt.status).toBe(401);
        await attempt.body?.cancel();
      }
    expect(await call({ action: "approve" }, key)).toBeUndefined();
  }
  expect(isNodeRoutingExcludedCommand("remote_shell_exchange")).toBe(true);
  expect(await call(request, "remote_shell", readOnlyToken)).toBeUndefined();
  expect(await call({ action: "approve" })).toBeUndefined();
  expect(
    (await source.tool({ ...caller, tabId: "plan", conversation: "test-plan" }, request)).error,
  ).toBeDefined();
  expect(await call({ action: "policy", mode: "always" })).toBeUndefined();
  const result = await call(request);
  expect(result?.state).toBe("open");
  const id = result!.id;
  const run = (action: string, input?: string) => call({ action, id, input });
  async function waitForOutput(marker: string) {
    let seen = "";
    for (let i = 0; i < 60; i++) {
      seen += (await run("read"))?.output ?? "";
      if (seen.includes(marker)) return true;
      await Bun.sleep(20);
    }
    return false;
  }
  // The job to interrupt prints the marker itself. Printed by the shell before
  // `sleep`, it could let Ctrl-C arrive first and leave the sleep running.
  await run("write", `sh -c "printf 'sample-%s\\n' 123; exec sleep 10"\n`);
  expect(await waitForOutput("sample-123")).toBe(true);
  await run("interrupt");
  await run("write", "printf 'done-%s\\n' 456\n");
  expect(await waitForOutput("done-456")).toBe(true);
  expect((await run("close"))?.state).toBe("closed");
  for (let i = 0; i < 50 && (await target.view()).sessions.length; i++) await Bun.sleep(10);
  expect((await target.view()).sessions).toHaveLength(0);
  for (const store of [local, remote]) {
    const audit = JSON.stringify(readStoredValue(store.getDataDir(), "remote-shell-audit.json"));
    for (const word of ["requested", "opened", "closed", "bk_desk", "bk_leaf", "codex"])
      expect(audit.includes(word)).toBe(true);
    for (const word of ["printf", "sample-", request.purpose, token, id])
      expect(audit.includes(word)).toBe(false);
  }
}, 15000);

test("a container request never falls back to the host, and an approval cannot cross a rebuild", async () => {
  const { target, source, remote, decide } = await pair();
  await policy(source, "ask");
  await policy(target, "always");
  const container = { ...request, containerEnvironmentId: "env-1" };
  expect((await source.tool(caller, container)).error).toBeDefined();
  await addEnvironment(remote, { environmentType: "containerized", containerId: "a".repeat(64) });
  const pending = await source.tool(caller, container);
  expect(pending.state).toBe("pending");
  expect(pending.scope).toContain("uid 1000");
  await remote.updateEnvironment("env-1", { containerId: "b".repeat(64) });
  await expect(decide(String(pending.id))).rejects.toThrow();
  expect((await target.view()).sessions).toHaveLength(0);
  await remote.updateEnvironment("env-1", {
    agentSettings: { executionPolicy: { approvals: "deny" } },
  });
  expect((await source.tool(caller, container)).error).toBeDefined();
});

test("a tightened agent sandbox revokes a pending request and blocks future requests", async () => {
  const { source, target, local, decide } = await pair();
  await policy(source, "ask");
  await policy(target, "always");
  const pending = await source.tool(caller, request);
  expect(pending.state).toBe("pending");
  await local.updateEnvironment("env-1", {
    agentSettings: { executionPolicy: { sandbox: "provider" } },
  });
  await expect(decide(String(pending.id))).rejects.toThrow();
  expect((await source.tool(caller, request)).error).toBeDefined();
  expect((await target.view()).sessions).toHaveLength(0);
});

test("only a tab that could use the remote shell is offered it, and a refused call says when it works", async () => {
  const { source, target, local } = await pair();
  await policy(source, "always");
  await policy(target, "always");
  const server = new AgentToolsServer(local, "127.0.0.1");
  server.setRemoteAccess(source);
  await server.start(0);
  clean.push(() => server.stop());
  const rpc = async (tabId: string, conversation: string | undefined, method: string) => {
    const { url, token } = server.connection(
      "env-1",
      "project-1",
      "host",
      tabId,
      undefined,
      conversation,
    );
    const response = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params:
          method === "tools/call" ? { name: "remote_shell", arguments: { action: "list" } } : {},
      }),
    });
    return response.text();
  };
  const offered = async (tabId: string, conversation?: string) =>
    (await rpc(tabId, conversation, "tools/list")).includes('"name":"remote_shell"');

  expect(await offered("tab-1", "test-tab-1")).toBe(true);
  // The user can leave Plan mode, so the tool stays and its refusal says so.
  expect(await offered("plan", "test-plan")).toBe(true);
  expect(await rpc("plan", "test-plan", "tools/call")).toContain("not in Plan mode");
  // A tab whose session is not on the record yet takes the environment's policy.
  expect(await offered("new-tab", "test-new")).toBe(true);
  // A terminal tab has no conversation to bind a shell to, and never gets one.
  expect(await offered("tab-1")).toBe(false);

  // Nothing these environments can do later makes the tool work in a new tab.
  await local.updateEnvironment("env-1", {
    agentSettings: { executionPolicy: { sandbox: "provider" } },
  });
  expect(await offered("new-tab", "test-new")).toBe(false);
  await local.updateEnvironment("env-1", {
    agentSettings: {},
    environmentType: "containerized",
  } as never);
  expect(await offered("tab-1", "test-tab-1")).toBe(false);
  // Only a command node has targets; the other end of the pair is not one.
  expect(await target.offered(caller)).toBe(false);
});

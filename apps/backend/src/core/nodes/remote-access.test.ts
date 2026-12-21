import { unknownCommand } from "@orkestrator/protocol/contract/errors";
import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RemoteShellMode, ShellExchange } from "@orkestrator/protocol/contract/domains/nodes";
import { OrkestratorGateway } from "../../gateway.js";
import { AgentToolsServer } from "../agent-tools.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerNodeCommands } from "../commands/registry-nodes.js";
import type { CommandHandler, CommandContext } from "../commands/context.js";
import { createStorage, addEnvironment } from "../native-agent/service-projection-test-support.js";
import { nativeAgentSessionStorageKey } from "../native-agent/session-key.js";
import { resolveNativeAgentExecutionPolicy } from "../native-agent/execution-policy.js";
import { readStoredValue } from "../storage/test-support.js";
import { RemoteAccess } from "./remote-access.js";
import { grantAdmits } from "./workspace-grant-test-support.js";
import { isNodeRoutingExcludedCommand } from "./node-routing.js";
import { stopTestNodeNetworks, TestNodeNetwork } from "./node-network-test-support.js";

const clean: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const stop of clean.splice(0).reverse()) await stop();
  await stopTestNodeNetworks();
});
const caller = { environmentId: "env-1", projectId: "project-1", tabId: "tab-1" };
const request = {
  action: "request",
  targetId: "bk_leaf",
  purpose: "Inspect test runtime",
} as const;
async function policy(service: RemoteAccess, mode: RemoteShellMode, disabled: string[] = []) {
  const { nodeId, revision } = await service.view();
  await service.manage({ nodeId, action: "policy", revision, mode, disabled });
}
async function pair() {
  let clock = Date.now();
  const dir = await mkdtemp(join(tmpdir(), "ork-shell-test-"));
  clean.push(() => rm(dir, { recursive: true, force: true }));
  const local = await createStorage(join(dir, "source"));
  const remote = await createStorage(join(dir, "target"));
  clean.push(
    () => local.close(),
    () => remote.close(),
  );
  await addEnvironment(local, { networkAccessMode: "full", worktreePath: dir });
  for (const tab of ["tab-1", "tab-2", "plan"]) {
    const logicalSessionKey = "env-env-1:" + tab;
    await local.getOrCreateNativeAgentSession(
      {
        key: nativeAgentSessionStorageKey("env-1", "codex", logicalSessionKey),
        logicalSessionKey,
        environmentId: "env-1",
        agent: "codex",
        origin: "interactive-native",
        owner: { kind: "environment", environmentId: "env-1", projectId: "project-1" },
        policy: resolveNativeAgentExecutionPolicy(
          { environmentType: "local", networkAccessMode: "full" },
          "interactive-native",
        ),
        controls: { mode: tab === "plan" ? "plan" : "build" },
      },
      async () => "test-" + tab,
    );
  }
  const network = new TestNodeNetwork();
  const leaf = await network.add("leaf");
  const target = new RemoteAccess(leaf.service, remote, () => clock);
  const context = { nodes: leaf.service, remoteAccess: target, storage: remote } as CommandContext;
  const commands = new Map<string, CommandHandler>();
  registerNodeCommands(registrarFrom((key, handler) => commands.set(key, handler)));
  const gateway = new OrkestratorGateway({
    backend: {
      invoke: async <T>(key: string, args = {}, invocation?: Parameters<CommandHandler>[2]) => {
        const handler = commands.get(key);
        if (!handler) throw unknownCommand(key, invocation?.domain);
        return (await handler(args, context, invocation)) as T;
      },
      hasCommand: (key) => commands.has(key),
      commandAccess: () => "internal",
    },
    dataDir: remote.getDataDir(),
    rendererRoot: dir,
    bindAddress: "127.0.0.1",
    port: 0,
    controlBindAddress: "127.0.0.1",
    controlPort: 0,
    allowNonTailscaleBind: true,
  });
  clean.push(
    () => gateway.stop(),
    () => target.dispose(),
  );
  const info = (await gateway.start())!;
  leaf.token = info.token;
  // Real gateway authentication and single invokes on loopback, fixture hello
  // and event stream. The route has no SSH adapter or fallback.
  const desk = await network.add("desk", {
    forceRegistration: true,
    extra: {
      fetchImpl: (async (input, init) => {
        if (String(input).endsWith("/invoke"))
          return fetch(info.browserUrl + "__orkestrator/invoke", init);
        return network.fetch(input, init);
      }) as typeof fetch,
    },
  });
  const node = await desk.service.addNode({
    routes: [{ id: "route", kind: "https", enabled: true, origin: leaf.origin }],
    token: info.token,
  });
  const link = desk.service.link(node.nodeId)!;
  const source = new RemoteAccess(desk.service, local, () => clock);
  clean.push(() => source.dispose());
  const decide = (id: string, action: "approve" | "deny" | "terminate" = "approve") =>
    source.manage({ nodeId: "bk_desk", action, id });
  return {
    source,
    gatewayUrl: info.browserUrl + "__orkestrator/invoke",
    target,
    link,
    local,
    remote,
    commands,
    decide,
    advance: (ms: number) => (clock += ms),
  };
}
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
    source.manage({ nodeId: "bk_desk", action: "policy", mode: "off", disabled: [], revision: 0 }),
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
  await expect(source.manage({ nodeId: "bk_wrong", action: "approve", id })).rejects.toThrow();
  expect(
    (await source.tool({ ...caller, tabId: "tab-2" }, { action: "read", id })).error,
  ).toBeDefined();
  const results = await Promise.allSettled([decide(id), decide(id)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect((await target.view()).sessions).toHaveLength(1);
  expect((await source.view(true)).sessions).toHaveLength(0);
  expect((await source.view()).sessions[0]?.purpose).toBeUndefined();
  expect(
    (await source.tool({ ...caller, tabId: "tab-2" }, { action: "write", id, input: "ignored" }))
      .error,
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
  const { url, token, readOnlyToken } = server.connection("env-1", "project-1", "host", "tab-1");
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
    const attempt = await fetch(gatewayUrl, {
      method: "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify({ command: key, args: { action: "approve" } }),
    });
    expect(attempt.status).toBe(401);
    await attempt.body?.cancel();
    expect(await call({ action: "approve" }, key)).toBeUndefined();
  }
  expect(isNodeRoutingExcludedCommand("remote_shell_exchange")).toBe(true);
  expect(await call(request, "remote_shell", readOnlyToken)).toBeUndefined();
  expect(await call({ action: "approve" })).toBeUndefined();
  expect((await source.tool({ ...caller, tabId: "plan" }, request)).error).toBeDefined();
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
  await run("write", "printf 'sample-%s\\n' 123; sleep 10\n");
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

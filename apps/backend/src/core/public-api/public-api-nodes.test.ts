import {
  createSandbox,
  envelope,
  startFakeGateway,
} from "../../../../../packages/cli/tests/support/client-harness.js";
import type { AgentInteractionRequest } from "@orkestrator/protocol/agent-interactions";
import { setActivity } from "./test-provider.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  PUBLIC_API_SCHEMA_VERSION,
  publicErrorEnvelope,
  publicSuccessEnvelope,
  type PublicActionResponse,
} from "@orkestrator/protocol/public-api";
import type {
  PublicAggregateAttentionPage,
  PublicAttentionPage,
  PublicAggregatePage,
  PublicNodeList,
  PublicProjectSummary,
} from "@orkestrator/protocol/public-api-resources";
import { call, cleanupNodeTopologies, topology } from "./node-test-support.js";
import { controlMcpAuthority, requestKey } from "./operation-ledger.js";

/**
 * `request.node` end to end: a command node and a leaf, each with real
 * storage and the real `public_action`, joined by the in-memory node network.
 * The leaf is the test-provider harness, so it has a ready environment and a
 * project of its own.
 */

afterEach(cleanupNodeTopologies);

test("topology cleanup removes every harness even when a node service fails to stop", async () => {
  const first = await topology();
  const second = await topology();
  const originalStop = first.commandNode.service.stop.bind(first.commandNode.service);
  const stop = spyOn(first.commandNode.service, "stop").mockImplementation(async () => {
    await originalStop();
    throw new Error("stop failed");
  });
  const leafStop = spyOn(first.leafNode.service, "stop");
  const secondStop = spyOn(second.commandNode.service, "stop");
  try {
    await expect(cleanupNodeTopologies()).rejects.toThrow("Failed to clean up");
    expect(leafStop).toHaveBeenCalledTimes(1);
    expect(secondStop).toHaveBeenCalledTimes(1);
    for (const harness of [
      first.command,
      first.leaf.harness,
      second.command,
      second.leaf.harness,
    ]) {
      expect(existsSync(harness.root)).toBe(false);
      expect(existsSync(harness.dataDir)).toBe(false);
    }
    await expect(cleanupNodeTopologies()).resolves.toBeUndefined();
  } finally {
    stop.mockRestore();
    leafStop.mockRestore();
    secondStop.mockRestore();
  }
});

test("a late command-node invocation cannot reopen removed leaf storage after network stop", async () => {
  const { network, leafNode, leaf, command } = await topology();
  const request = () =>
    network.fetch(`${leafNode.origin}/__orkestrator/invoke`, {
      method: "POST",
      headers: { authorization: `Bearer ${leafNode.token}` },
      body: JSON.stringify({ command: "get_projects", args: {} }),
    });
  // The same command reaches real storage before shutdown.
  expect((await request()).ok).toBe(true);
  const received = leafNode.received.length;
  await network.stop();
  await cleanupNodeTopologies();
  await expect(request()).rejects.toThrow("fetch failed");
  expect(leafNode.received).toHaveLength(received);
  expect(existsSync(leaf.harness.dataDir)).toBe(false);
  expect(existsSync(leaf.harness.root)).toBe(false);
  expect(existsSync(command.root)).toBe(false);
});

describe("node.list", () => {
  test("names this node and each leaf, and whether actions can be sent to it", async () => {
    const { command, leafId, commandId, leaf } = await topology();
    const listed = await call<PublicNodeList>(command, "node.list", {});
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.result.items.map((node) => [node.nodeId, node.self, node.publicActions])).toEqual(
      [
        [commandId, true, true],
        [leafId, false, true],
      ],
    );
    expect(listed.result.items[1]).toMatchObject({ available: true, state: "connected" });
    expect(JSON.stringify(listed)).not.toContain("token-leaf-secret");

    // The leaf is in leaf mode: it lists only itself and who controls it.
    const fromLeaf = await call<PublicNodeList>(leaf.harness, "node.list", {});
    if (!fromLeaf.ok) throw new Error(fromLeaf.error.message);
    expect(fromLeaf.result.mode).toBe("leaf");
    expect(fromLeaf.result.items).toHaveLength(1);
    expect(fromLeaf.result.controlledBy.map((entry) => entry.nodeId)).toEqual([commandId]);
  });

  test("always runs on the connected node", async () => {
    const { command, leafId } = await topology();
    const refused = await call(command, "node.list", {}, { node: leafId });
    expect(!refused.ok && refused.error.code).toBe("invalid-input");
  });
});

describe("request.node routes a public action to a leaf", () => {
  test("a read runs on the leaf and names it; the envelope stays the command node's", async () => {
    const { command, leaf, leafId } = await topology();
    const projects = await call<{ items: PublicProjectSummary[] }>(
      command,
      "project.list",
      {},
      { node: leafId },
    );
    if (!projects.ok) throw new Error(projects.error.message);
    expect(projects.result.items.map((project) => project.id)).toEqual([leaf.projectId]);
    expect(projects.node).toMatchObject({ nodeId: leafId, name: "leaf machine" });
    const own = await call(command, "capabilities", {});
    expect(projects.backend).toEqual(own.backend);
    // The command node's own projects are untouched.
    const local = await call<{ items: unknown[] }>(command, "project.list", {});
    expect(local.ok && local.result.items).toEqual([]);
  });

  test("CLI follow retries a leaf's invalid-input refusal through node routing", async () => {
    const { command, leafNode, leafId } = await topology();
    const inputs: Array<{ after?: string; knownToken?: string }> = [];
    const invokeLeaf = leafNode.commands.get("public_action")!;
    leafNode.commands.set("public_action", (args) => {
      if (args?.action !== "session.transcript") return invokeLeaf(args);
      const input = args.input as (typeof inputs)[number];
      inputs.push(input);
      if (input.after !== undefined) {
        return publicErrorEnvelope("session.transcript", {
          code: "invalid-input",
          message: "unknown key after",
        });
      }

      // Model a leaf that loses after support once the client holds a cursor.
      const initial = inputs.length === 1;
      return publicSuccessEnvelope("session.transcript", {
        sessionId: "ses_eA",
        order: "oldest-first",
        complete: true,
        truncated: false,
        historyEpoch: "epoch",
        freshness: "current",
        token: initial ? "first" : "second",
        ...(initial ? { afterCursor: "held-cursor" } : {}),
        messages: (initial ? ["first"] : ["first", "second"]).map((text) => ({
          id: text,
          role: "assistant",
          createdAt: null,
          text,
          textTruncated: false,
          parts: [],
        })),
      });
    });

    const box = await createSandbox({ virtualClock: true });
    try {
      const gateway = await startFakeGateway(async ({ body }) => {
        const result = await command.commands.get("public_action")!(body.args, command.context);
        return envelope(result as PublicActionResponse);
      });
      try {
        const dataDir = await box.publishDescriptor(gateway);
        const added = await box.run([
          "connection",
          "add",
          "local",
          "--data-dir",
          dataDir,
          "--default",
          "--no-check",
        ]);
        expect(added.code).toBe(0);
        const result = await box.run([
          "--node",
          leafId,
          "session",
          "transcript",
          "ses_eA",
          "--follow",
          "--timeout",
          "3s",
        ]);
        expect(result.err).toBe("");
        expect(result.code).toBe(0);
        expect(result.out).toBe("[assistant] first\n[assistant] second\n");
        expect(inputs[1]).toMatchObject({ knownToken: "first", after: "held-cursor" });
        expect(inputs[2]).toMatchObject({ knownToken: "first" });
        expect(inputs.slice(2).map((input) => input.after)).toEqual(
          Array(inputs.length - 2).fill(undefined),
        );
      } finally {
        await gateway.stop();
      }
    } finally {
      await box.cleanup();
    }
  });

  test("this node's own ID runs locally", async () => {
    const { command, commandId } = await topology();
    const response = await call(command, "project.list", {}, { node: commandId });
    expect(response.ok).toBe(true);
    expect(response.node?.nodeId).toBe(commandId);
  });

  test("a mutation keeps its request key across the hop and replays", async () => {
    const { command, leaf, leafId } = await topology();
    const input = { projectId: leaf.projectId, title: "From the command node" };
    const first = await call(command, "ticket.create", input, {
      node: leafId,
      requestId: "ticket-1",
    });
    if (!first.ok) throw new Error(first.error.message);
    const again = await call(command, "ticket.create", input, {
      node: leafId,
      requestId: "ticket-1",
    });
    expect(again.receipt?.operationId).toBe(first.receipt!.operationId);
    expect(again.receipt?.replayed).toBe(true);
    // The leaf holds the operation; the command node holds none.
    const onCommand = await command.storage.publicOperations.getPublicOperation(
      first.receipt!.operationId,
    );
    expect(onCommand.status).not.toBe("found");
    const onLeaf = await call(leaf.harness, "run.get", {
      operationId: first.receipt!.operationId,
    });
    expect(onLeaf.ok).toBe(true);
    const conflict = await call(
      command,
      "ticket.create",
      { ...input, title: "Something else" },
      { node: leafId, requestId: "ticket-1" },
    );
    expect(!conflict.ok && conflict.error.code).toBe("request-conflict");
  });

  test("a Control MCP credential's operations stay its own on the leaf", async () => {
    const { command, leaf, leafId, commandId } = await topology();
    const input = { projectId: leaf.projectId, title: "Scoped" };
    const alice = controlMcpAuthority("alice");
    const bob = controlMcpAuthority("bob");
    const byAlice = await call(command, "ticket.create", input, {
      node: leafId,
      requestId: "same-key",
      authority: alice,
    });
    const byBob = await call(command, "ticket.create", input, {
      node: leafId,
      requestId: "same-key",
      authority: bob,
    });
    if (!byAlice.ok || !byBob.ok) throw new Error("ticket.create failed");
    expect(byBob.receipt!.operationId).not.toBe(byAlice.receipt!.operationId);
    const record = await leaf.harness.storage.publicOperations.getPublicOperation(
      byAlice.receipt!.operationId,
    );
    expect(record.status === "found" && record.record.authority).toBe(
      `node:${commandId}/control-mcp:alice`,
    );
    // Bob cannot read Alice's receipt there, nor can the leaf's operator replay into it.
    const peek = await call(
      command,
      "run.get",
      { operationId: byAlice.receipt!.operationId },
      { node: leafId, authority: bob },
    );
    expect(!peek.ok && peek.error.code).toBe("not-found");
    const own = await call(
      command,
      "run.get",
      { operationId: byAlice.receipt!.operationId },
      { node: leafId, authority: alice },
    );
    expect(own.ok).toBe(true);
  });

  test("the operator-only cascade stays operator-only on the leaf", async () => {
    const { command, leaf, leafId } = await topology();
    const refused = await call(
      command,
      "project.remove",
      { projectId: leaf.projectId, cascade: true },
      { node: leafId, requestId: "cascade", authority: controlMcpAuthority("alice") },
    );
    expect(!refused.ok && refused.error.code).toBe("capability-unavailable");
  });

  test("a leaf refuses a relayed credential from a command node it is not attached to", async () => {
    const { leaf, leafId } = await topology();
    const response = (await leaf.harness.commands.get("public_action")!(
      {
        schemaVersion: PUBLIC_API_SCHEMA_VERSION,
        action: "project.list",
        actionVersion: 1,
        input: {},
        relayedAuthority: { controllerId: "bk_stranger", authority: "control-mcp:alice" },
      },
      leaf.harness.context,
    )) as PublicActionResponse;
    expect(!response.ok && response.error.code).toBe("capability-unavailable");
    expect(leafId).toBeTruthy();
  });
});

describe("node errors", () => {
  test("an unknown node is node-not-found", async () => {
    const { command } = await topology();
    const response = await call(command, "project.list", {}, { node: "bk_nobody" });
    expect(!response.ok && response.error.code).toBe("node-not-found");
    expect(!response.ok && response.error.exitCode).toBe(3);
  });

  test("an offline leaf: reads are node-unavailable, a lost mutation is node-outcome-unknown", async () => {
    const { command, leaf, leafNode, leafId } = await topology();
    leafNode.online = false;
    const read = await call(command, "project.list", {}, { node: leafId });
    expect(!read.ok && read.error.code).toBe("node-unavailable");
    const write = await call(
      command,
      "ticket.create",
      { projectId: leaf.projectId, title: "Lost" },
      { node: leafId, requestId: "lost-1" },
    );
    expect(!write.ok && write.error.code).toBe("node-outcome-unknown");
    expect(!write.ok && write.error.retryable).toBe(true);
    expect(!write.ok && write.error.details?.requestId).toBe("lost-1");
    // Back online, the same key settles it exactly once.
    leafNode.online = true;
    const retried = await call(
      command,
      "ticket.create",
      { projectId: leaf.projectId, title: "Lost" },
      { node: leafId, requestId: "lost-1" },
    );
    expect(retried.ok).toBe(true);
  });

  test("a leaf too old for node routing is node-unsupported and receives nothing", async () => {
    const { command, leafNode, leafId } = await topology({ leafRelay: false });
    const before = leafNode.received.filter((entry) => entry.command === "public_action").length;
    const response = await call(command, "project.list", {}, { node: leafId });
    expect(!response.ok && response.error.code).toBe("node-unsupported");
    expect(leafNode.received.filter((entry) => entry.command === "public_action").length).toBe(
      before,
    );
    const listed = await call<PublicNodeList>(command, "node.list", {});
    expect(listed.ok && listed.result.items[1]!.publicActions).toBe(false);
  });

  test("a leaf cannot route onward: its own registry is suspended", async () => {
    const { leaf, commandId } = await topology();
    const response = await call(leaf.harness, "project.list", {}, { node: commandId });
    expect(!response.ok && response.error.code).toBe("node-unsupported");
  });
});

describe("node all", () => {
  test("aggregate reads tag every item with its node and report each node", async () => {
    const { command, leaf, leafId, commandId } = await topology();
    const page = await call<PublicAggregatePage<PublicProjectSummary>>(
      command,
      "project.list",
      {},
      { node: "all" },
    );
    if (!page.ok) throw new Error(page.error.message);
    expect(page.result.items.map((item) => [item.nodeId, item.id])).toEqual([
      [leafId, leaf.projectId],
    ]);
    expect(page.result.items[0]!.nodeName).toBe("leaf machine");
    expect(page.result.nodes.map((node) => [node.nodeId, node.ok, node.total])).toEqual([
      [commandId, true, 0],
      [leafId, true, 1],
    ]);
    const environments = await call<PublicAggregatePage<{ id: string }>>(
      command,
      "environment.list",
      {},
      { node: "all" },
    );
    expect(environments.ok && environments.result.items.map((item) => item.id)).toEqual(["env-1"]);
    const attention = await call<{ nodes: Array<{ nodeId: string; cursor?: string }> }>(
      command,
      "attention.list",
      {},
      { node: "all" },
    );
    expect(attention.ok && attention.result.nodes.every((node) => node.cursor)).toBe(true);
  });

  test("an offline leaf is reported, not fatal", async () => {
    const { command, leafNode, leafId } = await topology();
    leafNode.online = false;
    const page = await call<PublicAggregatePage<unknown>>(
      command,
      "project.list",
      {},
      {
        node: "all",
      },
    );
    if (!page.ok) throw new Error(page.error.message);
    const leafResult = page.result.nodes.find((node) => node.nodeId === leafId);
    expect(leafResult).toMatchObject({ ok: false, error: { code: "node-unavailable" } });
    expect(page.warnings?.length).toBe(1);
  });

  test("only aggregate reads take all, and their cursors are per node", async () => {
    const { command, leaf } = await topology();
    const mutation = await call(
      command,
      "ticket.create",
      { projectId: leaf.projectId, title: "x" },
      { node: "all", requestId: "all-1" },
    );
    expect(!mutation.ok && mutation.error.code).toBe("invalid-input");
    const paged = await call(command, "project.list", { cursor: "abc" }, { node: "all" });
    expect(!paged.ok && paged.error.code).toBe("invalid-input");
    const scoped = await call(
      command,
      "environment.list",
      { projectId: leaf.projectId },
      { node: "all" },
    );
    expect(!scoped.ok && scoped.error.code).toBe("invalid-input");
  });
});

describe("node regression coverage", () => {
  test("a local caller cannot claim an attached controller's credential", async () => {
    const { command, commandId, leaf, leafId } = await topology();
    const created = await call(
      command,
      "ticket.create",
      { projectId: leaf.projectId, title: "private" },
      { node: leafId, requestId: "private-key", authority: controlMcpAuthority("alice") },
    );
    expect(created.ok).toBe(true);
    for (const authority of [
      "control-mcp:alice",
      "operator",
      "bad-authority",
      "node:bk_other/control-mcp:alice",
    ]) {
      const response = (await leaf.harness.commands.get("public_action")!(
        {
          schemaVersion: 1,
          action: "run.get",
          actionVersion: 1,
          input: { operationId: created.receipt!.operationId },
          relayedAuthority: { controllerId: commandId, authority },
        },
        leaf.harness.context,
      )) as PublicActionResponse;
      expect(!response.ok && response.error.code).toBe(
        authority === "control-mcp:alice" ? "capability-unavailable" : "invalid-input",
      );
      expect(response.receipt).toBeUndefined();
    }
    const legitimate = await call(
      command,
      "run.get",
      { operationId: created.receipt!.operationId },
      { node: leafId, authority: controlMcpAuthority("alice") },
    );
    expect(legitimate.ok).toBe(true);
  });

  test("aggregate attention delivers every item covered by per-node cursors", async () => {
    const { command, leaf, leafId } = await topology();
    const expected: string[] = [];
    for (const harness of [command, leaf.harness]) {
      for (let index = 0; index < 2; index += 1) {
        const key = `attention-${index}`;
        const { record } = await harness.storage.publicOperations.admitPublicOperation({
          authority: "operator",
          action: "ticket.create",
          scope: "project:test",
          requestId: key,
          requestKey: requestKey("operator", "ticket.create", "project:test", key),
          fingerprint: "0".repeat(64),
          generation: "test",
        });
        await harness.storage.publicOperations.updatePublicOperation(
          record.operationId,
          (current) => ({
            ...current,
            state: "succeeded",
            stage: "completed",
          }),
        );
        expected.push(record.operationId);
      }
    }
    const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 100);
    try {
      const first = await call<PublicAggregateAttentionPage>(
        command,
        "attention.list",
        { limit: 1 },
        { node: "all" },
      );
      if (!first.ok) throw new Error(first.error.message);
      expect(first.result.items).toHaveLength(2);
      expect(first.result.more).toBe(2);
      expect(first.result.counts.runs).toBe(4);
      expect(first.result.items.map((item) => item.at)).toEqual(
        first.result.items
          .map((item) => item.at)
          .sort()
          .reverse(),
      );
      const delivered = first.result.items.flatMap((item) =>
        item.kind === "run" ? [item.operationId] : [],
      );
      for (const node of first.result.nodes) {
        let cursor = node.cursor!;
        for (let page = 0; page < 4; page += 1) {
          const next = await call<PublicAttentionPage>(
            command,
            "attention.list",
            { limit: 1, cursor },
            { node: node.nodeId },
          );
          if (!next.ok) throw new Error(next.error.message);
          delivered.push(
            ...next.result.items.flatMap((item) => (item.kind === "run" ? [item.operationId] : [])),
          );
          cursor = next.result.cursor;
          if (!next.result.more) break;
        }
      }
      expect(delivered.sort()).toEqual(expected.sort());
      expect(first.result.nodes.some((node) => node.nodeId === leafId)).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });

  test("losing only a committed mutation's response replays one durable side effect", async () => {
    const { command, leaf, leafNode, leafId } = await topology();
    const original = leafNode.commands.get("public_action")!;
    let lost = false;
    leafNode.commands.set("public_action", async (args) => {
      const response = await original(args);
      if (args.action === "ticket.create" && !lost) {
        lost = true;
        throw new Error("response lost after commit");
      }
      return response;
    });
    const input = { projectId: leaf.projectId, title: "one durable ticket" };
    const first = await call(command, "ticket.create", input, {
      node: leafId,
      requestId: "committed-lost",
    });
    expect(!first.ok && first.error.code).toBe("node-outcome-unknown");
    const replay = await call(command, "ticket.create", input, {
      node: leafId,
      requestId: "committed-lost",
    });
    expect(replay.receipt?.replayed).toBe(true);
    const listed = await leaf.harness.call<{ items: unknown[] }>("ticket.list", {
      projectId: leaf.projectId,
    });
    expect(listed.ok && listed.result.items).toHaveLength(1);
  });

  test("disabled and mid-read failed nodes retain healthy aggregate results", async () => {
    const { command, commandNode, leafNode, leafId } = await topology();
    const original = leafNode.commands.get("public_action")!;
    leafNode.commands.set("public_action", async (args) => {
      if (args.action === "project.list") throw new Error("disconnected during read");
      return original(args);
    });
    const mid = await call<PublicAggregatePage<unknown>>(
      command,
      "project.list",
      {},
      { node: "all" },
    );
    expect(mid.ok && mid.result.nodes.find((node) => node.nodeId === leafId)?.ok).toBe(false);
    expect(mid.ok && mid.warnings?.length).toBe(1);
    await commandNode.service.updateNode({ nodeId: leafId, enabled: false });
    const disabled = await call<PublicAggregatePage<unknown>>(
      command,
      "project.list",
      {},
      { node: "all" },
    );
    expect(
      disabled.ok && disabled.result.nodes.find((node) => node.nodeId === leafId),
    ).toMatchObject({
      ok: false,
      error: { code: "node-unavailable", message: expect.stringContaining("disabled") },
    });
  });
});

test("aggregate attention orders a blocking leaf question before a newer local run", async () => {
  const { command, leaf } = await topology();
  const session = await leaf.harness.call<{ tabId: string }>(
    "session.start",
    { environmentId: "env-1", agent: "claude", prompt: "work" },
    { requestId: "blocking-run" },
  );
  if (!session.ok) throw new Error(session.error.message);
  const providerSessionId = leaf.stub.sends[0]!.sessionId;
  leaf.stub.pending.push({
    version: 1,
    id: "question",
    provider: "claude",
    kind: "command-approval",
    origin: "interactive-native",
    sessionId: providerSessionId,
    state: "pending",
    revision: 1,
    presentation: { title: "Approve work", questions: [] },
    createdAt: Date.now() - 1_000,
    updatedAt: Date.now() - 1_000,
  } as AgentInteractionRequest);
  setActivity(leaf.service, "claude", session.result.tabId, providerSessionId, "waiting");
  const { record } = await command.storage.publicOperations.admitPublicOperation({
    authority: "operator",
    action: "ticket.create",
    scope: "project:test",
    requestId: "newer",
    requestKey: requestKey("operator", "ticket.create", "project:test", "newer"),
    fingerprint: "0".repeat(64),
    generation: "test",
  });
  await command.storage.publicOperations.updatePublicOperation(record.operationId, (current) => ({
    ...current,
    state: "succeeded",
    stage: "completed",
  }));
  const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 100);
  try {
    const attention = await call<PublicAggregateAttentionPage>(
      command,
      "attention.list",
      { limit: 1 },
      { node: "all" },
    );
    if (!attention.ok) throw new Error(attention.error.message);
    expect(attention.result.items.map((item) => item.kind)).toEqual(["interaction", "run"]);
    expect(attention.result.counts).toMatchObject({ interactions: 1, runs: 1 });
    expect(attention.result.more).toBe(0);
  } finally {
    clock.mockRestore();
  }
});

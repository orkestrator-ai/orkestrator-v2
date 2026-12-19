import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readAgentMailCarriers, renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { toNodeProjectSummary } from "@orkestrator/protocol/node-summaries";
import { unknownBackendCommandMessage } from "@orkestrator/protocol/unknown-command";
import { AGENT_MAIL_UNVERIFIED_HANDOVER_REASON } from "../storage/agent-mail-store.js";
import { AgentMailService } from "../agent-mail-service.js";
import { NativeAgentService } from "../native-agent/service.js";
import {
  createProviderStub,
  refusingInvoke,
} from "../native-agent/service-projection-test-support.js";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { registrarFrom } from "./registry-contracts.js";
import { registerNodeCommands } from "./registry-nodes.js";
import { copyCommittedCheckout } from "../git/checkout-template-test-support.js";
import { createProject } from "../storage/service.js";

const worlds: MailWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
const localKey = "github.com/example/client";
const remoteKey = "github.com/example/server";
async function setup() {
  const command = await MailWorld.create();
  worlds.push(command);
  const leaf = await MailWorld.create();
  worlds.push(leaf);
  await command.storage.updateProject(command.projectId, {
    gitUrl: "https://" + localKey + ".git",
  });
  const remote = await leaf.storage.updateProject(leaf.projectId, {
    gitUrl: "https://" + remoteKey + ".git",
  });
  const home = (await command.coordinator.ensure(ORKESTRATOR_WORKSPACE_ID)).workspace;
  const conversation = coordinatorMainConversation(home)!;
  await command.coordinator.assignConversationAgent(home.projectId, conversation.id, "codex");
  async function turn(origin: "mail" | "user", filter: string[] = []) {
    await command.storage.coordinators.mutateCoordinatorWorkspace(home.projectId, (ws) => ({
      ...ws!,
      conversations: ws!.conversations.map((c) => ({
        ...c,
        lastTurnOrigin: origin,
        homeMachineFilter: filter,
      })),
    }));
  }
  await turn("user");
  const commands = new Map<string, CommandHandler>();
  registerNodeCommands(registrarFrom((name, handler) => commands.set(name, handler)));
  const remoteNode = {
    nodeId: "bk_leaf",
    view: { displayName: "Build" },
    available: true,
    freshness: "current",
    loadedAt: 1,
    projects: [toNodeProjectSummary("bk_leaf" as BackendId, { ...remote }, 0)!],
  };
  const link = { attached: true, dropReply: false, wrongReceipt: false, olderNode: false };
  // The home main's live turn, as the native activity observer reports it.
  const homeTurn = { state: "working" as "working" | "waiting" | "idle" | "unknown" };
  const routed: Record<string, unknown>[] = [];
  const context = (world: MailWorld) =>
    ({
      storage: world.storage,
      coordinators: world.coordinator,
      runtime: { coordinatorRequests: world.coordinatorRequests },
      drainAgentMail: () => world.mail.drainInjects(),
      nativeAgents: { sessionTurnActivitySnapshot: () => homeTurn.state },
      nodes: {
        status: async () => ({ nodeId: "bk_command", mode: "command" }),
        listControllers: () => (link.attached ? [{ controllerId: "bk_command" }] : []),
        link: () => ({ hello: { domains: { "node-mail": { min: 1, max: 1 } } } }),
      },
      nodePortal: {
        summaries: async () => ({ selfId: "bk_command", nodes: [remoteNode] }),
        invokeOnNode: async (input: { command: string; args: Record<string, unknown> }) => {
          routed.push(input.args);
          // An older leaf advertises node-mail v1 without this command.
          if (link.olderNode) throw new Error(unknownBackendCommandMessage(input.command));
          const result = await commands.get(input.command)!(input.args, context(leaf));
          if (link.wrongReceipt)
            return {
              outcome: "ok",
              result: {
                ...input.args,
                projectId: "different",
                outcome: "delivered",
                messageId: "other",
              },
            };
          return link.dropReply ? { outcome: "unknown" } : { outcome: "ok", result };
        },
      },
    }) as unknown as CommandContext;
  const send = (key: string, instructions: string, requestId = "build-1") =>
    commands.get("delegate_home_project_work")!(
      {
        coordinatorId: home.id,
        conversationId: conversation.id,
        mailboxIncarnationId: conversation.mailboxIncarnationId,
        key,
        requestId,
        instructions,
      },
      context(command),
    ) as Promise<Record<string, unknown>>;
  const replayLeaf = () => commands.get("deliver_home_project_work")!(routed[0]!, context(leaf));
  return { command, leaf, turn, homeTurn, send, remoteNode, link, routed, replayLeaf };
}

test("one request across visible projects reaches only each main, once across concurrent retries and restart", async () => {
  const { command, leaf, send, routed, replayLeaf } = await setup();
  const side = await command.addSide();
  await leaf.closeMain();
  const [local, remote, retry] = await Promise.all([
    send(localKey, "Build client"),
    send(remoteKey, "Build server"),
    send(remoteKey, "Build server"),
  ]);
  expect(local).toMatchObject({ key: localKey, projectId: command.projectId, status: "delivered" });
  expect(remote).toMatchObject({ key: remoteKey, projectId: leaf.projectId, status: "delivered" });
  expect(retry.messageId).toBe(remote.messageId);
  expect(local.delegationId).not.toBe(remote.delegationId);
  expect(routed).toHaveLength(1);
  const main = await command.main();
  expect(command.received(main)).toEqual(["Build client"]);
  expect(command.received(side)).toEqual([]);
  const other = await leaf.main();
  expect(leaf.received(other)).toEqual(["Build server"]);
  const mail = await leaf.storage.getAgentMailMessage(
    other.environmentId,
    other.tabId,
    String(remote.messageId),
  );
  expect(mail.from).toMatchObject({
    kind: "system",
    source: "home-delegation",
    resourceId: remote.delegationId,
  });
  expect(mail.route).toBe("coordinator");
  const carrier = renderAgentMailCarrier(mail);
  expect(carrier).toContain("Organise implementation");
  expect(readAgentMailCarriers(carrier).entries[0]?.body).toBe("Build server");
  await command.restart();
  expect(await send(remoteKey, "Build server")).toMatchObject({
    replayed: true,
    messageId: remote.messageId,
  });
  expect(await send(remoteKey, "Different work")).toMatchObject({ status: "unconfirmed" });
  expect(routed).toHaveLength(1);
  await leaf.finishTurn(other);
  await replayLeaf();
  await leaf.deliver();
  expect(leaf.wakes(other)).toBe(1);
});

test("the first request creates and assigns a main without opening the project", async () => {
  const { command, send } = await setup();
  const checkout = await copyCommittedCheckout(join(command.root, "new-project"));
  const project = await command.storage.addProject(
    createProject("https://github.com/example/new.git", checkout),
  );
  expect(await command.storage.coordinators.getCoordinatorWorkspace(project.id)).toBeNull();
  // Exercise the native cold-start path, including the coordinator rules and
  // the session dispatch gate. Only the model provider is a stand-in.
  const provider = createProviderStub("codex");
  await command.mail.shutdown();
  const native = new NativeAgentService(command.storage, refusingInvoke, {
    provider: async () => provider.provider,
    coordinatorDelegationAvailable: async () => true,
  });
  try {
    command.mail = new AgentMailService(command.storage, native, {
      dispatchMailInject: async () => {
        throw new Error("unexpected terminal");
      },
    });
    await command.mail.init();
    const result = await send("github.com/example/new", "Build it");
    expect(result).toMatchObject({ projectId: project.id, status: "delivered" });
    const workspace = (await command.storage.coordinators.getCoordinatorWorkspace(project.id))!;
    const main = coordinatorMainConversation(workspace)!;
    expect(main.agent).toBe("codex");
    const message = await command.storage.getAgentMailMessage(
      coordinatorRuntimeId(workspace.id, main.id),
      main.tabId,
      String(result.messageId),
    );
    expect(message).toMatchObject({ body: "Build it", placement: "injected" });
    expect(provider.createSession).toHaveBeenCalledTimes(1);
    expect(provider.send).toHaveBeenCalledTimes(1);
    const prompt = provider.send.mock.calls[0]![1];
    expect(prompt).toContain("Main coordinator:");
    expect(prompt).toContain("Build it");
    expect(prompt).toContain("Organise implementation");
    expect(main.lastTurnOrigin).toBe("mail");
  } finally {
    await command.mail.shutdown();
    await native.shutdown();
  }
});

test("a busy main receives queued work once when idle, without a premature confirmation", async () => {
  const { command, send } = await setup();
  const main = await command.main();
  command.startTurn(main);
  const queued = await send(localKey, "Build later");
  expect(queued).toMatchObject({
    key: localKey,
    status: "unconfirmed",
    messageId: expect.any(String),
  });
  expect(command.wakes(main)).toBe(0);
  await command.finishTurn(main);
  expect(command.received(main)).toEqual(["Build later"]);
});

test("lost replies stay unconfirmed and cannot redirect to a different copy", async () => {
  const { leaf, command, send, routed, link } = await setup();
  link.dropReply = true;
  expect(await send(remoteKey, "Build server")).toMatchObject({
    key: remoteKey,
    nodeId: "bk_leaf",
    status: "unconfirmed",
    message: expect.stringContaining("could not be confirmed"),
  });
  expect(await send(remoteKey, "Build server")).toMatchObject({
    status: "unconfirmed",
    replayed: true,
  });
  await command.storage.updateProject(command.projectId, {
    gitUrl: "https://" + remoteKey + ".git",
  });
  // The directory now selects the command node's copy. The stored handoff
  // still names the original machine and is replayed, never redirected.
  expect(await send(remoteKey, "Build server")).toMatchObject({
    status: "unconfirmed",
    replayed: true,
    nodeId: "bk_leaf",
  });
  expect(routed).toHaveLength(1);
  expect(leaf.received(await leaf.main())).toEqual(["Build server"]);
  expect(command.wakes(await command.main())).toBe(0);
});

test("mail turns, filters, stale summaries and detached controllers cannot start a main", async () => {
  const { turn, remoteNode, send, routed, leaf, link } = await setup();
  await leaf.closeMain();
  await turn("mail");
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "unconfirmed" });
  await turn("user", ["bk_command"]);
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "unconfirmed" });
  await turn("user");
  remoteNode.freshness = "stale";
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "unconfirmed" });
  expect(routed).toHaveLength(0);
  remoteNode.freshness = "current";
  link.attached = false;
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("No mail sent"),
  });
  expect(routed).toHaveLength(1);
  expect(
    coordinatorMainConversation(
      (await leaf.storage.coordinators.getCoordinatorWorkspace(leaf.projectId))!,
    ),
  ).toBeUndefined();
  // The refusal came before any effect, so the same request delivers once
  // the controller is attached again, and only once.
  link.attached = true;
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered", replayed: true });
  expect(routed).toHaveLength(2);
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
});

test("a bridge refusal or missing checkout is never confirmed", async () => {
  const { command, send } = await setup();
  const main = await command.main();
  command.refuseNext.add(command.key(main));
  expect(await send(localKey, "Try starting")).toMatchObject({
    status: "unconfirmed",
    projectId: command.projectId,
    message: expect.stringContaining("retry automatically"),
  });
  const missing = await command.storage.addProject(
    createProject("https://github.com/example/missing.git"),
  );
  expect(await send("github.com/example/missing", "Try missing")).toMatchObject({
    status: "unconfirmed",
    projectId: missing.id,
    message: expect.stringContaining("No mail sent"),
  });
});

test("a mismatched receipt is not proof that this project received the request", async () => {
  const { link, send, leaf } = await setup();
  link.wrongReceipt = true;
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "unconfirmed",
    projectId: leaf.projectId,
  });
});

test("a pause on the target is respected independently of other handoffs", async () => {
  const { command, leaf, send } = await setup();
  await leaf.coordinator.setPaused(leaf.projectId, true);
  expect(await send(remoteKey, "Wait")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("paused"),
  });
  expect(await send(localKey, "Build")).toMatchObject({ status: "delivered" });
  expect(command.received(await command.main())).toEqual(["Build"]);
  expect(leaf.wakes(await leaf.main())).toBe(0);
});

test("disabled messaging on the leaf blocks startup before assigning a coordinator", async () => {
  const { leaf, send } = await setup();
  await leaf.closeMain();
  const config = await leaf.storage.loadConfig();
  await leaf.storage.updateGlobalConfig({
    ...config.global,
    agentMessaging: { ...config.global.agentMessaging!, enabled: false },
  });
  expect(await send(remoteKey, "Build")).toMatchObject({
    key: remoteKey,
    status: "unconfirmed",
    message: expect.stringContaining("disabled"),
  });
  expect(
    coordinatorMainConversation(
      (await leaf.storage.coordinators.getCoordinatorWorkspace(leaf.projectId))!,
    ),
  ).toBeUndefined();
});

test("a definitive no-send refusal can be retried under the same request ID once resolved", async () => {
  const { leaf, send, routed } = await setup();
  await leaf.coordinator.setPaused(leaf.projectId, true);
  expect(await send(remoteKey, "Wait")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("same request ID"),
  });
  await leaf.coordinator.setPaused(leaf.projectId, false);
  const delivered = await send(remoteKey, "Wait");
  expect(delivered).toMatchObject({ status: "delivered" });
  // Delivered work is never sent again under that ID.
  expect(await send(remoteKey, "Wait")).toMatchObject({
    replayed: true,
    messageId: delivered.messageId,
  });
  expect(routed).toHaveLength(2);
  expect(leaf.received(await leaf.main())).toEqual(["Wait"]);
});

test("an older machine without the command is refused before contact and can be retried", async () => {
  const { leaf, link, send } = await setup();
  link.olderNode = true;
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("does not support delegation"),
  });
  expect(leaf.received(await leaf.main())).toEqual([]);
  link.olderNode = false;
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
});

test("a muted main's inbox rejects the request and says so", async () => {
  const { leaf, send } = await setup();
  const main = await leaf.main();
  await leaf.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
    mutedInbound: true,
  });
  const result = await send(remoteKey, "Build");
  expect(result).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("muted and rejected"),
  });
  expect(String(result.message)).toContain("new request ID");
  expect(await leaf.undelivered(main)).toEqual([]);
  expect(leaf.received(main)).toEqual([]);
  expect(leaf.wakes(main)).toBe(0);
});

test("a coordinator whose start recorded an error is reported blocked, then delivers once", async () => {
  const { command, send } = await setup();
  const main = await command.main();
  command.refuseNext.add(command.key(main));
  command.onRefuse = async () => {
    await command.storage.coordinators.mutateCoordinatorWorkspace(command.projectId, (ws) => ({
      ...ws!,
      conversations: ws!.conversations.map((c) =>
        c.id === main.conversationId ? { ...c, startupError: "Bridge failed to start" } : c,
      ),
    }));
  };
  const result = await send(localKey, "Build");
  expect(result).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("failed to start"),
  });
  expect(String(result.message)).not.toContain("retry automatically");
  expect(command.received(main)).toEqual([]);
  // The user fixes and retries the coordinator; the stored request arrives once.
  await command.coordinator.retryConversation(command.projectId, main.conversationId!);
  await command.storage.retryAgentMailInject(
    main.environmentId,
    main.tabId,
    String(result.messageId),
  );
  await command.deliver();
  await command.finishTurn(main);
  expect(command.received(main)).toEqual(["Build"]);
});

test("a leaf project whose repository changed under the same id receives nothing", async () => {
  const { leaf, send, routed } = await setup();
  await leaf.closeMain();
  // The command node still holds the summary for the original repository.
  await leaf.storage.updateProject(leaf.projectId, {
    gitUrl: "https://github.com/example/replacement.git",
  });
  expect(await send(remoteKey, "Build server")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("No mail sent"),
  });
  expect(routed).toHaveLength(1);
  expect(
    coordinatorMainConversation(
      (await leaf.storage.coordinators.getCoordinatorWorkspace(leaf.projectId))!,
    ),
  ).toBeUndefined();
});

test("delegation needs the user's turn to still be running", async () => {
  const { homeTurn, send, routed, leaf } = await setup();
  for (const state of ["idle", "unknown"] as const) {
    homeTurn.state = state;
    expect(await send(remoteKey, "Late", `late-${state}`)).toMatchObject({
      status: "unconfirmed",
      message: expect.stringContaining("running user turn"),
    });
  }
  expect(routed).toHaveLength(0);
  expect(leaf.received(await leaf.main())).toEqual([]);
  homeTurn.state = "waiting";
  expect(await send(remoteKey, "Now")).toMatchObject({ status: "delivered" });
});

test("a completed handoff replays after the turn, filter or visibility changes", async () => {
  const { turn, homeTurn, remoteNode, send, routed } = await setup();
  const delivered = await send(remoteKey, "Build server");
  expect(delivered).toMatchObject({ status: "delivered" });
  await turn("mail", ["bk_command"]);
  homeTurn.state = "idle";
  remoteNode.freshness = "stale";
  expect(await send(remoteKey, "Build server")).toMatchObject({
    key: remoteKey,
    requestId: "build-1",
    status: "delivered",
    replayed: true,
    messageId: delivered.messageId,
  });
  // Different instructions under the same ID never replay the stored answer.
  expect(await send(remoteKey, "Something else")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("running user turn"),
  });
  expect(routed).toHaveLength(1);
});

test("replacing a main never resends a request whose first dispatch is unconfirmed", async () => {
  const { command, send } = await setup();
  const first = await command.main();
  command.loseAnswerNext.add(command.key(first));
  const unconfirmed = await send(localKey, "First", "first");
  expect(unconfirmed).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("awaiting confirmation"),
  });
  expect(command.received(first)).toEqual(["First"]);
  await command.closeMain();
  expect(await send(localKey, "Second", "second")).toMatchObject({ status: "delivered" });
  const replacement = await command.main();
  expect(replacement.conversationId).not.toBe(first.conversationId);
  await command.finishTurn(replacement);
  expect(command.received(replacement)).toEqual(["Second"]);
  const held = await command.storage.getAgentMailMessage(
    replacement.environmentId,
    replacement.tabId,
    String(unconfirmed.messageId),
  );
  expect(held).toMatchObject({
    placement: "stored",
    placementReason: AGENT_MAIL_UNVERIFIED_HANDOVER_REASON,
  });
});

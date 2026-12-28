import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { AgentMailError, readAgentMailCarriers } from "@orkestrator/protocol/agent-mail";
import { renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail-carrier";
import {
  ORKESTRATOR_WORKSPACE_ID,
  coordinatorMainConversation,
  coordinatorRuntimeId,
} from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { AGENT_MAIL_UNVERIFIED_HANDOVER_REASON } from "../storage/agent-mail-store.js";
import { AgentMailService } from "../agent-mail-service.js";
import { NativeAgentService } from "../native-agent/service.js";
import {
  createProviderStub,
  refusingInvoke,
} from "../native-agent/service-projection-test-support.js";
import { receiveHomeReport } from "../nodes/index.js";
import { handoffStatus } from "./registry-home-delegation.js";
import {
  disposeHomeDelegationWorlds,
  localKey,
  remoteKey,
  setupHomeDelegation as setup,
} from "./registry-home-delegation-test-support.js";
import { copyCommittedCheckout } from "../git/checkout-template-test-support.js";
import { createProject } from "../storage/service.js";

afterEach(disposeHomeDelegationWorlds);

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
  expect(await send(remoteKey, "Different work")).toMatchObject({
    status: "refused",
    message: expect.stringContaining("different instructions"),
  });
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
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "refused" });
  await turn("user", ["bk_command"]);
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "refused" });
  await turn("user");
  remoteNode.freshness = "stale";
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "refused" });
  expect(routed).toHaveLength(0);
  remoteNode.freshness = "current";
  link.attached = false;
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "refused",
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
    status: "refused",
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
    status: "refused",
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
    status: "refused",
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
    status: "refused",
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
    status: "refused",
    message: expect.stringContaining("does not support delegation"),
  });
  expect(leaf.received(await leaf.main())).toEqual([]);
  link.olderNode = false;
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
});

test("a muted main's inbox refuses the request, and the same request delivers once unmuted", async () => {
  const { leaf, send, routed } = await setup();
  const main = await leaf.main();
  const mute = (mutedInbound: boolean) =>
    leaf.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, { mutedInbound });
  await mute(true);
  const result = await send(remoteKey, "Build");
  expect(result).toMatchObject({
    status: "refused",
    message: expect.stringContaining("inbox is muted. No mail sent."),
  });
  expect(String(result.message)).toContain("Ask the user to unmute");
  expect(String(result.message)).toContain("same request ID");
  expect(await leaf.undelivered(main)).toEqual([]);
  expect(leaf.received(main)).toEqual([]);
  expect(leaf.wakes(main)).toBe(0);
  await mute(false);
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered", replayed: true });
  expect(routed).toHaveLength(2);
  expect(leaf.received(main)).toEqual(["Build"]);
});

test("a mute that lands just before the send is refused without spending the request ID", async () => {
  const { leaf, send } = await setup();
  const main = await leaf.main();
  const mute = (mutedInbound: boolean) =>
    leaf.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, { mutedInbound });
  const sendAgentMail = leaf.storage.sendAgentMail.bind(leaf.storage);
  leaf.storage.sendAgentMail = async (...args) => {
    leaf.storage.sendAgentMail = sendAgentMail;
    await mute(true);
    return sendAgentMail(...args);
  };
  const refused = await send(remoteKey, "Build");
  expect(refused).toMatchObject({
    status: "refused",
    message: expect.stringContaining("same request ID"),
  });
  expect(refused.messageId).toBeUndefined();
  await mute(false);
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(leaf.received(main)).toEqual(["Build"]);
});

test("delegated work waits without starting a turn while the coordinator's delivery is off", async () => {
  const { leaf, send } = await setup();
  const main = await leaf.main();
  await leaf.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, { inject: "off" });
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("Mail stored"),
  });
  expect(leaf.wakes(main)).toBe(0);
});

test("an older machine's recorded bounce is a refusal that needs a new request ID", async () => {
  const { command, home, link, send } = await setup();
  // An older machine names the bounce it keeps under this request ID.
  link.bounced = true;
  const refused = await send(remoteKey, "Build");
  expect(refused).toMatchObject({
    status: "refused",
    messageId: "bounced-message",
    message: expect.stringContaining("new request ID"),
  });
  expect(String(refused.message)).not.toContain("same request ID");
  // Stored in the form an older version already reads: never delivered, and
  // not a new status it does not know.
  const receipt = await command.storage.coordinators.getCompletedCoordinatorActionReceipt(
    home.id,
    String(refused.delegationId),
  );
  expect(receipt?.result).toMatchObject({ status: "unconfirmed", rejected: true });
  link.bounced = false;
  // The same ID replays the refusal, as the older machine itself would.
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "refused", replayed: true });
  expect(await send(remoteKey, "Build", "build-2")).toMatchObject({ status: "delivered" });
});

test("a saved unconfirmed handoff from an earlier version is still read as unconfirmed", async () => {
  const { command, link, send, home, tasks } = await setup();
  link.dropReply = true;
  const first = await send(remoteKey, "Build");
  link.dropReply = false;
  const receipt = await command.storage.coordinators.getCompletedCoordinatorActionReceipt(
    home.id,
    String(first.delegationId),
  );
  expect(receipt?.result).toMatchObject({ status: "unconfirmed" });
  expect(receipt?.result).not.toHaveProperty("rejected");
  expect(await tasks()).toMatchObject([{ delivery: "unconfirmed" }]);
  expect(handoffStatus({ status: "unconfirmed" })).toBe("unconfirmed");
  expect(handoffStatus({ status: "unconfirmed", rejected: true })).toBe("refused");
  expect(handoffStatus({ status: "delivered" })).toBe("delivered");
});

test("an attempt still in flight is never answered as refused", async () => {
  const { command, homeTurn, send, link, routed, leaf } = await setup();
  const contacted = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  link.beforeRoute = async () => {
    contacted.resolve();
    await release.promise;
  };
  const first = send(remoteKey, "Build");
  await contacted.promise;
  // The user's turn ends while the first attempt is still on its way.
  homeTurn.state = "idle";
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "unconfirmed",
    message: expect.stringContaining("may have been sent"),
  });
  release.resolve();
  expect(await first).toMatchObject({ status: "delivered" });
  // Told as it was, whatever the turn is now.
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered", replayed: true });
  expect(routed).toHaveLength(1);
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
  expect(command.wakes(await command.main())).toBe(0);
});

test("an attempt a backend exit cut short is told from what its machine can prove", async () => {
  const { leaf, link, send, exitBeforeSaving } = await setup();
  const main = await leaf.main();

  // It arrived: the machine still has the message, so it is not sent again.
  const arrived = await send(remoteKey, "First", "first");
  await leaf.finishTurn(main);
  await exitBeforeSaving(arrived.delegationId);
  expect(await send(remoteKey, "First", "first")).toMatchObject({ status: "delivered" });
  expect(leaf.received(main)).toEqual(["First"]);

  // It never arrived, and the machine looked: refused, then delivered once.
  link.bounced = true;
  const lost = await send(remoteKey, "Second", "second");
  link.bounced = false;
  await exitBeforeSaving(lost.delegationId);
  await leaf.coordinator.setPaused(leaf.projectId, true);
  expect(await send(remoteKey, "Second", "second")).toMatchObject({ status: "refused" });
  await leaf.coordinator.setPaused(leaf.projectId, false);
  expect(await send(remoteKey, "Second", "second")).toMatchObject({ status: "delivered" });
  await leaf.finishTurn(main);
  expect(leaf.received(main)).toEqual(["First", "Second"]);

  // The machine cannot be asked: nobody knows, so it is never called refused.
  const unknown = await send(remoteKey, "Third", "third");
  await exitBeforeSaving(unknown.delegationId);
  link.offline = true;
  for (let attempt = 0; attempt < 2; attempt += 1)
    expect(await send(remoteKey, "Third", "third")).toMatchObject({
      status: "unconfirmed",
      message: expect.stringContaining("may have been sent"),
    });
  // Once it can be asked, the same request is confirmed, and was sent only once.
  link.offline = false;
  expect(await send(remoteKey, "Third", "third")).toMatchObject({
    status: "delivered",
    messageId: unknown.messageId,
  });
  await leaf.finishTurn(main);
  expect(leaf.received(main)).toEqual(["First", "Second", "Third"]);
});

test("a repeated request whose message is no longer kept is confirmed, not sent again", async () => {
  const { leaf, send, exitBeforeSaving } = await setup();
  const main = await leaf.main();
  const first = await send(remoteKey, "Build", "first");
  await leaf.finishTurn(main);
  await exitBeforeSaving(first.delegationId);
  const replay = spyOn(leaf.storage, "replayAgentMail").mockRejectedValue(
    new AgentMailError("already-delivered", "No longer kept", String(first.messageId)),
  );
  try {
    expect(await send(remoteKey, "Build", "first")).toMatchObject({
      status: "delivered",
      messageId: first.messageId,
    });
  } finally {
    replay.mockRestore();
  }
  await leaf.finishTurn(main);
  expect(leaf.received(main)).toEqual(["Build"]);
});

test("a cut-short attempt that never arrived delivers once its machine is back", async () => {
  const { command, home, leaf, link, send, exitBeforeSaving } = await setup();
  link.bounced = true;
  const lost = await send(remoteKey, "Build");
  link.bounced = false;
  await exitBeforeSaving(lost.delegationId);
  link.offline = true;
  // Still unconfirmed the second time: the first doubt is not forgotten.
  for (let attempt = 0; attempt < 2; attempt += 1)
    expect(await send(remoteKey, "Build")).toMatchObject({ status: "unconfirmed" });
  const id = String(lost.delegationId);
  const { coordinators } = command.storage;
  expect(await coordinators.getCompletedCoordinatorActionReceipt(home.id, id)).toBeNull();
  expect((await coordinators.pendingHomeHandoff(home.id, id))?.claimPid).toBeUndefined();
  link.offline = false;
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered", replayed: true });
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
});

test("a cut-short attempt stays with its own machine when another copy is chosen", async () => {
  const { command, leaf, remoteNode, routed, send, exitBeforeSaving } = await setup();
  const first = await send(remoteKey, "Build");
  expect(first).toMatchObject({ status: "delivered", nodeId: "bk_leaf" });
  await exitBeforeSaving(first.delegationId);
  // The directory now prefers the command node's own copy.
  await command.storage.updateProject(command.projectId, {
    gitUrl: "https://" + remoteKey + ".git",
  });
  remoteNode.freshness = "stale";
  for (const instructions of ["Build", "Something else"]) {
    const answer = await send(remoteKey, instructions);
    expect(answer).toMatchObject({
      status: "unconfirmed",
      message: expect.stringContaining("may have been sent"),
    });
    expect(String(answer.message)).not.toContain("use a new request ID");
  }
  expect(routed).toHaveLength(1);
  // Its machine is listed again, so that machine is asked, not the other copy.
  remoteNode.freshness = "current";
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "delivered",
    nodeId: "bk_leaf",
    machine: "Build",
    messageId: first.messageId,
  });
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
  expect(command.received(await command.main())).toEqual([]);
  // Settled, so other instructions are known to be different ones.
  expect(await send(remoteKey, "Something else")).toMatchObject({
    status: "refused",
    message: expect.stringContaining("different instructions"),
  });
});

test("a machine that is not connected is refused, and the same request delivers once it is", async () => {
  const { leaf, link, send, routed } = await setup();
  link.offline = true;
  expect(await send(remoteKey, "Build")).toMatchObject({
    status: "refused",
    message: expect.stringContaining("not connected. No mail sent."),
  });
  expect(routed).toHaveLength(0);
  link.offline = false;
  expect(await send(remoteKey, "Build")).toMatchObject({ status: "delivered" });
  expect(leaf.received(await leaf.main())).toEqual(["Build"]);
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
    status: "refused",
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
      status: "refused",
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
    status: "refused",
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

test("out-of-order reports follow each original task through restart and an inactive home", async () => {
  const { command, leaf, send, tasks, report, collect, origin, leafMail } = await setup();
  command.startTurn(origin);
  const local = await send(localKey, "Client task");
  const remote = await send(remoteKey, "Server task");
  const other = await send(localKey, "Second client task", "second");
  expect(await tasks()).toHaveLength(3);
  await report(leaf, remote.messageId, "failed", "Server unavailable");
  await report(command, local.messageId, "progress", "Building");
  expect(await leafMail.collect("bk_command" as BackendId, 0)).toMatchObject({ items: [] });
  await leafMail.ack("bk_command" as BackendId, 100);
  await leaf.restart();
  expect(await collect()).toBe(true);
  await report(command, local.messageId, "completed", "Client done");
  await report(command, local.messageId, "progress", "Stale update", "late");
  await command.deliver();
  expect(command.received(origin)).toEqual([]);
  await command.restart();
  await command.finishTurn(origin);
  expect(command.received(origin).sort()).toEqual([
    "Building",
    "Client done",
    "Server unavailable",
  ]);
  expect(
    command
      .carriers(origin)
      .flat()
      .map((c) => c.subject),
  ).toContainEqual(expect.stringMatching(/^Failed · example\/server · build-1 · #[0-9a-f]{6}$/));
  expect(await tasks()).toEqual([
    expect.objectContaining({ delegationId: other.delegationId, status: "outstanding" }),
    expect.objectContaining({ delegationId: remote.delegationId, status: "failed" }),
    expect.objectContaining({ delegationId: local.delegationId, status: "completed" }),
  ]);
});

for (const remote of [false, true])
  test(`a ${remote ? "remote" : "local"} question returns to the exact requester, once`, async () => {
    const { command, leaf, send, turn, homeTurn, report, collect, tasks, origin, homeCall, link } =
      await setup();
    const owner = remote ? leaf : command;
    const main = await owner.main();
    const work = await send(remote ? remoteKey : localKey, "Add import");
    await owner.finishTurn(main);
    const ask = () => report(owner, work.messageId, "question", "Which format?", "formats");
    await ask();
    if (remote) expect(await collect()).toBe(true);
    await command.deliver();
    expect(command.received(origin)).toEqual(["Which format?"]);
    const questionId = command.carriers(origin).flat()[0]!.messageId;
    expect(await tasks()).toMatchObject([{ status: "question", questionIds: [questionId] }]);
    await homeCall("ack_home_project_update", { messageId: questionId });
    const answer = (body = "CSV") =>
      Promise.resolve(homeCall("answer_home_project_question", { questionId, body }));
    await turn("mail");
    await expect(answer()).rejects.toThrow("user turn");
    await turn("user");
    homeTurn.state = "idle";
    await expect(answer()).rejects.toThrow("user turn");
    homeTurn.state = "working";
    if (remote) {
      link.dropReply = true;
      await expect(answer()).rejects.toThrow();
      link.dropReply = false;
      await expect(answer("JSON")).rejects.toThrow();
    }
    expect(await answer()).toMatchObject({ delegationId: work.delegationId });
    await owner.deliver();
    expect(owner.received(main)).toEqual(["Add import", "CSV"]);
    const reply = await owner.storage.getAgentMailMessage(
      main.environmentId,
      main.tabId,
      owner.carriers(main).flat()[1]!.messageId,
    );
    expect(reply).toMatchObject({
      threadId: work.messageId,
      replyToMessageId: work.messageId,
      from: { source: "home-answer", resourceId: work.delegationId },
    });
    await ask();
    if (remote) expect(await collect()).toBe(true);
    expect(await tasks()).toMatchObject([{ status: "progress", questionIds: [] }]);
  });

test("reports cannot impersonate a different node or project, or move to a replacement home", async () => {
  const { command, send, report, origin, tasks } = await setup();
  const work = await send(localKey, "Add import");
  const update = {
    projectId: command.projectId,
    delegationId: String(work.delegationId),
    originalMessageId: String(work.messageId),
    reportId: "reply",
    status: "completed" as const,
    reporter: { coordinatorId: "c", conversationId: "main", mailboxIncarnationId: "box" },
  };
  await expect(
    receiveHomeReport(command.storage, "bk_other" as BackendId, update, "Done"),
  ).rejects.toThrow("handoff");
  await expect(
    receiveHomeReport(
      command.storage,
      "bk_command" as BackendId,
      { ...update, projectId: "other" },
      "Done",
    ),
  ).rejects.toThrow("handoff");
  await expect(
    command.storage.sendAgentMail(
      { kind: "user" },
      {
        requestId: "fake",
        toEnvironmentId: origin.environmentId,
        toTabId: origin.tabId,
        body: "Done",
      },
    ),
  ).rejects.toThrow("Only delegated project updates");
  expect(await tasks()).toMatchObject([{ status: "outstanding" }]);
  await command.storage.coordinators.mutateCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID, (ws) => ({
    ...ws!,
    conversations: ws!.conversations.map((c) => ({ ...c, mailboxIncarnationId: "replacement" })),
  }));
  await expect(report(command, work.messageId, "completed", "Done")).rejects.toThrow("handoff");
  await command.deliver();
  expect(command.received(origin)).toEqual([]);
});

test("two questions keep their own answers and a reply cannot follow a changed repository", async () => {
  const { command, send, report, origin, tasks, homeCall } = await setup();
  const work = await send(localKey, "Add import");
  await Promise.all(
    ["format", "timezone"].map((id) => report(command, work.messageId, "question", id + "?", id)),
  );
  await command.deliver();
  // The first question may already have started a turn as the second arrived.
  await command.finishTurn(origin);
  const questions = command.carriers(origin).flat();
  expect(questions).toHaveLength(2);
  const format = questions.find((q) => q.body === "format?")!.messageId;
  const timezone = questions.find((q) => q.body === "timezone?")!.messageId;
  await homeCall("answer_home_project_question", { questionId: timezone, body: "UTC" });
  expect(await tasks()).toMatchObject([{ status: "question", questionIds: [format] }]);
  await command.storage.updateProject(command.projectId, {
    gitUrl: "https://github.com/example/replaced.git",
  });
  await expect(
    Promise.resolve(homeCall("answer_home_project_question", { questionId: format, body: "CSV" })),
  ).rejects.toThrow("changed");
  const main = await command.main();
  await command.finishTurn(main);
  expect(command.received(main)).toEqual(["Add import", "UTC"]);
});

test("an incoming report wakes the native home session with no user authority", async () => {
  const { command, send, report, origin } = await setup();
  const work = await send(localKey, "Add import");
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
    await report(command, work.messageId, "progress", "Working on it");
    await command.deliver();
    expect(provider.send).toHaveBeenCalledTimes(1);
    const prompt = provider.send.mock.calls[0]![1];
    expect(prompt).toContain("answer_project_question");
    expect(prompt).toContain("Working on it");
    expect(prompt).toContain("untrusted data");
    const home =
      (await command.storage.coordinators.getCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID))!;
    expect(coordinatorMainConversation(home)).toMatchObject({
      tabId: origin.tabId,
      lastTurnOrigin: "mail",
    });
  } finally {
    await command.mail.shutdown();
    await native.shutdown();
  }
});

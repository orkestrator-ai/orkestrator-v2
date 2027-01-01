import { afterEach, expect, spyOn, test } from "bun:test";
import { AgentMailError } from "@orkestrator/protocol/agent-mail";
import { renderAgentMailCarrier } from "@orkestrator/protocol/agent-mail-carrier";
import { ORKESTRATOR_WORKSPACE_ID, coordinatorRuntimeId } from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { HomeReportRefusedError } from "../nodes/index.js";
import { homeReportSubject } from "../nodes/home-reports.js";
import {
  disposeHomeDelegationWorlds,
  localKey,
  remoteKey,
  setupHomeDelegation as setup,
} from "./registry-home-delegation-test-support.js";

afterEach(disposeHomeDelegationWorlds);

type World = Awaited<ReturnType<typeof setup>>;

/** Delegate to a project, have its main ask one question, and show it at home. */
async function asked(world: World, remote = false) {
  const { command, leaf, send, report, collect, origin } = world;
  const owner = remote ? leaf : command;
  const main = await owner.main();
  const work = await send(remote ? remoteKey : localKey, "Add import");
  await owner.finishTurn(main);
  await report(owner, work.messageId, "question", "Which format?", "formats");
  if (remote) expect(await collect()).toBe(true);
  await command.deliver();
  const questionId = command.carriers(origin).flat().at(-1)!.messageId;
  const answer = (body = "CSV") =>
    Promise.resolve(world.homeCall("answer_home_project_question", { questionId, body }));
  return { owner, main, work, questionId, answer };
}

test("a muted project inbox refuses a clarification without spending its request ID", async () => {
  const world = await setup();
  const { owner, main, work, answer } = await asked(world);
  await owner.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
    mutedInbound: true,
  });
  await expect(answer()).rejects.toThrow("muted");
  expect(await world.tasks()).toMatchObject([{ status: "question" }]);
  await owner.storage.updateAgentMailboxPolicy(main.environmentId, main.tabId, {
    mutedInbound: false,
  });
  expect(await answer()).toMatchObject({ delegationId: work.delegationId });
  await owner.deliver();
  expect(owner.received(main)).toEqual(["Add import", "CSV"]);
});

test("a muted Orkestrator inbox keeps a leaf's report queued until it is unmuted", async () => {
  const { command, send, report, collect, leaf, origin, leafMail } = await setup();
  const work = await send(remoteKey, "Add import");
  await command.storage.updateAgentMailboxPolicy(origin.environmentId, origin.tabId, {
    mutedInbound: true,
  });
  await report(leaf, work.messageId, "progress", "Working");
  expect(await collect()).toBe(false);
  expect(await leafMail.pending("bk_command" as BackendId)).toBe(1);
  await command.storage.updateAgentMailboxPolicy(origin.environmentId, origin.tabId, {
    mutedInbound: false,
  });
  expect(await collect()).toBe(true);
  expect(await leafMail.pending("bk_command" as BackendId)).toBe(0);
  await command.deliver();
  expect(command.received(origin)).toEqual(["Working"]);
});

test("a report Orkestrator will never accept leaves the leaf outbox; a transient failure stays queued", async () => {
  const { command, send, report, collect, leaf, origin, leafMail, tasks } = await setup();
  const work = await send(remoteKey, "Add import");
  const write = spyOn(command.storage.coordinators, "recordHomeWork");
  write.mockImplementationOnce(async () => {
    throw new Error("disk full");
  });
  await report(leaf, work.messageId, "progress", "Working");
  expect(await collect()).toBe(false);
  expect(await leafMail.pending("bk_command" as BackendId)).toBe(1);
  expect(await collect()).toBe(true);
  expect(await tasks()).toMatchObject([{ status: "progress" }]);
  // Filing a report only queues it. Deliver it before the replacement, which
  // drops whatever still waits (the tests below).
  await command.deliver();
  expect(command.received(origin)).toEqual(["Working"]);
  // Idle again, so a later report accepted by mistake would be delivered below.
  await command.finishTurn(origin);
  // The home main is replaced: no later report for that handoff can be filed.
  await command.storage.coordinators.mutateCoordinatorWorkspace(ORKESTRATOR_WORKSPACE_ID, (ws) => ({
    ...ws!,
    conversations: ws!.conversations.map((c) => ({ ...c, mailboxIncarnationId: "replacement" })),
  }));
  await report(leaf, work.messageId, "completed", "Done");
  expect(await collect()).toBe(true);
  expect(await collect()).toBe(true);
  expect(await leafMail.pending("bk_command" as BackendId)).toBe(0);
  await command.deliver();
  expect(command.received(origin)).toEqual(["Working"]);
});

// A report answers the conversation that delegated the work. A successor never
// sent that request and cannot list the task or answer its question, so what
// still waits for the old conversation is dropped, not handed over
// (docs/architecture/agent-messaging.md, "Delegated work in Orkestrator").
for (const [replacement, status] of [
  ["closed", "progress"],
  ["closed", "question"],
  ["kept as a side agent", "progress"],
  ["kept as a side agent", "question"],
] as const)
  test(`a ${status} report still waiting when its home conversation is ${replacement} reaches no one`, async () => {
    const world = await setup();
    const { command, home, conversation, send, report, collect, leaf, origin, leafMail } = world;
    const work = await send(remoteKey, "Add import");
    // Busy, so the report is accepted but waits for the turn to end.
    command.startTurn(origin);
    await report(leaf, work.messageId, status, "Which format?");
    expect(await collect()).toBe(true);
    expect(await leafMail.pending("bk_command" as BackendId)).toBe(0);
    await command.deliver();
    const waiting = () =>
      command.storage.getAgentMailMailbox(origin.environmentId, origin.tabId, { limit: 10 });
    const { messages } = await waiting();
    expect(messages).toMatchObject([{ placement: "pending-inject" }]);
    const questionId = messages[0]!.id;
    expect(await world.tasks()).toMatchObject([
      { status, questionIds: status === "question" ? [questionId] : [] },
    ]);

    if (replacement === "closed")
      await command.coordinator.closeConversation(home.projectId, conversation.id);
    else await command.coordinator.convertToSideAgent(home.projectId, conversation.id);
    const { workspace, main } = await command.coordinator.ensureMainConversation(home.projectId);
    expect(main.id).not.toBe(conversation.id);
    const successor = {
      ...origin,
      environmentId: coordinatorRuntimeId(workspace.id, main.id),
      tabId: main.tabId,
      logicalSessionKey: main.logicalSessionKey,
    };
    await command.finishTurn(origin);
    await command.finishTurn(successor);

    expect(command.received(origin)).toEqual([]);
    expect(command.received(successor)).toEqual([]);
    const inbox = await command.storage.getAgentMailMailbox(
      successor.environmentId,
      successor.tabId,
      { limit: 10 },
    );
    expect(inbox.messages).toEqual([]);
    const asSuccessor = {
      conversationId: main.id,
      mailboxIncarnationId: main.mailboxIncarnationId,
    };
    const listed = await world.homeCall("list_home_project_work", { ...asSuccessor, offset: 0 });
    expect(listed).toMatchObject({ tasks: [] });
    if (status === "question") {
      // It has an agent in a user turn, so only the question's owner stands in the way.
      expect(main.agent).toBeDefined();
      await world.turn("user");
      const answer = world.homeCall("answer_home_project_question", {
        ...asSuccessor,
        questionId,
        body: "CSV",
      });
      await expect(Promise.resolve(answer)).rejects.toThrow("Expected an open question");
      const asker = await leaf.main();
      await leaf.finishTurn(asker);
      expect(leaf.received(asker)).toEqual(["Add import"]);
    }
    // The old inbox keeps it, marked as never delivered.
    expect((await waiting()).messages).toMatchObject([
      { placement: "undeliverable", placementReason: "tab-closed" },
    ]);
  });

test("an acknowledged question is answered from its handoff even after its mail is gone", async () => {
  const world = await setup();
  const { owner, main, questionId, answer } = await asked(world);
  await world.homeCall("ack_home_project_update", { messageId: questionId });
  await world.command.storage.deleteAgentMailByEnvironment(world.origin.environmentId);
  expect(await world.tasks()).toMatchObject([{ status: "question", questionIds: [questionId] }]);
  expect(await answer()).toMatchObject({ placement: expect.any(String) });
  await owner.deliver();
  expect(owner.received(main)).toEqual(["Add import", "CSV"]);
});

test("a question whose tracking write failed opens on replay, even after newer progress", async () => {
  const { command, send, report, tasks, origin, homeCall } = await setup();
  const main = await command.main();
  const work = await send(localKey, "Add import");
  await command.finishTurn(main);
  spyOn(command.storage.coordinators, "recordHomeWork").mockImplementationOnce(async () => {
    throw new Error("disk full");
  });
  const ask = () => report(command, work.messageId, "question", "Which format?", "formats");
  await expect(Promise.resolve(ask())).rejects.toThrow("disk full");
  await report(command, work.messageId, "progress", "Still going", "later");
  await ask();
  const [task] = await tasks();
  expect(task).toMatchObject({ status: "question" });
  expect(task!.questionIds).toHaveLength(1);
  await command.deliver();
  // The first update may already have started a turn as the next arrived.
  await command.finishTurn(origin);
  expect(command.received(origin).sort()).toEqual(["Still going", "Which format?"]);
  const questionId = (task!.questionIds as string[])[0]!;
  await homeCall("answer_home_project_question", { questionId, body: "CSV" });
  await ask();
  expect(await tasks()).toMatchObject([{ status: "progress", questionIds: [] }]);
});

test("a leaf's report is remembered for as long as its outbox may offer it again", async () => {
  const world = await setup();
  await asked(world, true);
  expect(await world.command.storage.outboxRecordNodeIds()).toEqual(["bk_leaf"]);
});

test("a question offered again after its message is gone still opens, and is not sent twice", async () => {
  const { command, send, report, tasks, origin } = await setup();
  const main = await command.main();
  const work = await send(localKey, "Add import");
  await command.finishTurn(main);
  const tracking = spyOn(command.storage.coordinators, "recordHomeWork").mockImplementationOnce(
    async () => {
      throw new Error("disk full");
    },
  );
  const ask = () => report(command, work.messageId, "question", "Which format?", "formats");
  await expect(Promise.resolve(ask())).rejects.toThrow("disk full");
  tracking.mockRestore();
  const replay = spyOn(command.storage, "replayAgentMail").mockRejectedValue(
    new AgentMailError("already-delivered", "No longer kept", "gone"),
  );
  try {
    await ask();
  } finally {
    replay.mockRestore();
  }
  expect(await tasks()).toMatchObject([{ status: "question", questionIds: ["gone"] }]);
  await command.deliver();
  expect(command.received(origin)).toEqual(["Which format?"]);
});

test("the open-question cap refuses before anything reaches Orkestrator", async () => {
  const { command, send, report, home, tasks, origin } = await setup();
  const work = await send(localKey, "Add import");
  const delegationId = String(work.delegationId);
  for (let i = 0; i < 200; i += 1)
    await command.storage.coordinators.recordHomeWork(home.id, delegationId, {
      kind: "report",
      messageId: `seed-${String(i).padStart(3, "0")}`,
      status: "question",
      question: {
        id: `seed-${i}`,
        reportId: `r-${i}`,
        originalMessageId: String(work.messageId),
        asker: { coordinatorId: "c", conversationId: "m", mailboxIncarnationId: "i" },
      },
    });
  const refused = report(command, work.messageId, "question", "One more?", "more");
  await expect(Promise.resolve(refused)).rejects.toBeInstanceOf(HomeReportRefusedError);
  await expect(Promise.resolve(refused)).rejects.toThrow("Too many open questions");
  expect((await tasks())[0]!.questionIds).toHaveLength(200);
  await command.deliver();
  expect(command.received(origin)).toEqual([]);
});

test("a replaced project main never receives the clarification its predecessor asked for", async () => {
  const { command, send, report, homeCall, origin, tasks } = await setup();
  const first = await command.main();
  command.loseAnswerNext.add(command.key(first));
  const work = await send(localKey, "First", "first");
  expect(work).toMatchObject({ status: "unconfirmed" });
  await report(command, work.messageId, "question", "Which format?", "formats");
  await command.deliver();
  const questionId = command.carriers(origin).flat().at(-1)!.messageId;
  await command.closeMain();
  expect(await send(localKey, "Second", "second")).toMatchObject({ status: "delivered" });
  const replacement = await command.main();
  await command.finishTurn(replacement);
  const answer = (body: string) =>
    Promise.resolve(homeCall("answer_home_project_question", { questionId, body }));
  expect(await answer("CSV")).toMatchObject({ placement: "superseded" });
  // Settled: a retry, even with other text, gets the same answer and sends nothing.
  expect(await answer("JSON")).toMatchObject({ placement: "superseded" });
  await command.finishTurn(replacement);
  expect(command.received(replacement)).toEqual(["Second"]);
  expect(await tasks()).toContainEqual(
    expect.objectContaining({ delegationId: work.delegationId, questionIds: [] }),
  );
});

test("a request from an older command node offers no updates and refuses one before queueing", async () => {
  const { leaf, commands, context, report, leafMail } = await setup();
  const legacy = (await commands.get("deliver_home_project_work")!(
    {
      controllerId: "bk_command",
      projectId: leaf.projectId,
      repositoryKey: remoteKey,
      delegationId: "home-" + "b".repeat(64),
      instructions: "Legacy work",
    },
    context(leaf),
  )) as Record<string, unknown>;
  expect(legacy).toMatchObject({ outcome: "delivered" });
  expect(legacy.homeReports).toBeUndefined();
  const main = await leaf.main();
  const mail = await leaf.storage.getAgentMailMessage(
    main.environmentId,
    main.tabId,
    String(legacy.messageId),
  );
  expect(renderAgentMailCarrier(mail)).not.toContain("report_project_work");
  await expect(
    Promise.resolve(report(leaf, legacy.messageId, "progress", "Working")),
  ).rejects.toThrow("cannot receive project updates");
  expect(await leafMail.pending("bk_command" as BackendId)).toBe(0);
});

test("an answer waits for a concurrent terminal report and is then refused", async () => {
  const world = await setup();
  const { owner, main, work, answer } = await asked(world);
  const { command, home } = world;
  const delegationId = String(work.delegationId);
  let release!: () => void;
  let held!: () => void;
  const holding = new Promise<void>((resolve) => (held = resolve));
  const settle = command.storage.coordinators.withHomeReport(delegationId, async () => {
    held();
    await new Promise<void>((resolve) => (release = resolve));
    await command.storage.coordinators.recordHomeWork(home.id, delegationId, {
      kind: "report",
      messageId: "zzz-final",
      status: "completed",
    });
  });
  await holding;
  const answering = answer();
  release();
  await settle;
  await expect(answering).rejects.toThrow("open question");
  await owner.deliver();
  expect(owner.received(main)).toEqual(["Add import"]);
});

test("an identical retry confirms a delivered answer; different text is refused", async () => {
  const world = await setup();
  const { owner, main, work, answer } = await asked(world);
  const first = await answer("CSV");
  expect(first).toMatchObject({ delegationId: work.delegationId });
  // The reply was lost on the way back: the same answer reports the same delivery.
  expect(await answer("CSV")).toEqual(first);
  await expect(answer("JSON")).rejects.toThrow("already answered differently");
  await owner.deliver();
  expect(owner.received(main)).toEqual(["Add import", "CSV"]);
});

test("deleting a local project purges its reports from Orkestrator, keeping others", async () => {
  const { command, leaf, send, report, collect, origin } = await setup();
  command.startTurn(origin);
  const local = await send(localKey, "Client task");
  const remote = await send(remoteKey, "Server task");
  await report(command, local.messageId, "progress", "Client secret detail");
  await report(leaf, remote.messageId, "progress", "Server progress");
  expect(await collect()).toBe(true);
  await command.storage.deleteAgentMailByProject(command.projectId);
  const inbox = await command.storage.getAgentMailMailbox(origin.environmentId, origin.tabId, {
    limit: 10,
  });
  const purged = inbox.messages.find((m) => m.from.kind === "system" && m.from.sourceProjectId);
  expect(purged).toMatchObject({ placement: "expired", placementReason: "sender-deleted" });
  expect(purged?.subject).toBeUndefined();
  await command.finishTurn(origin);
  expect(command.received(origin)).toEqual(["Server progress"]);
});

test("a fast local report waits for its handoff to be confirmed", async () => {
  const { command, send, report, tasks, origin } = await setup();
  const coordinators = command.storage.coordinators;
  const complete = coordinators.completeCoordinatorActionReceipt.bind(coordinators);
  let release!: () => void;
  let dispatched!: () => void;
  const reached = new Promise<void>((resolve) => (dispatched = resolve));
  spyOn(coordinators, "completeCoordinatorActionReceipt").mockImplementationOnce(
    async (...args) => {
      dispatched();
      await new Promise<void>((resolve) => (release = resolve));
      return complete(...args);
    },
  );
  const sending = send(localKey, "Add import");
  await reached;
  const main = await command.main();
  const messageId = command.carriers(main).flat()[0]!.messageId;
  const reporting = Promise.resolve(report(command, messageId, "progress", "Started"));
  await new Promise((resolve) => setTimeout(resolve, 300));
  release();
  await sending;
  expect(await reporting).toMatchObject({ placement: expect.any(String) });
  expect(await tasks()).toMatchObject([{ status: "progress" }]);
  await command.deliver();
  expect(command.received(origin)).toEqual(["Started"]);
});

test("a report against a handoff whose delivery reply was lost is still accepted", async () => {
  const { command, leaf, send, report, collect, link, origin, tasks } = await setup();
  link.dropReply = true;
  const work = await send(remoteKey, "Add import");
  link.dropReply = false;
  expect(work).toMatchObject({ status: "unconfirmed" });
  expect(work.messageId).toBeUndefined();
  const main = await leaf.main();
  await leaf.deliver();
  const messageId = leaf.carriers(main).flat()[0]!.messageId;
  await report(leaf, messageId, "progress", "Working");
  expect(await collect()).toBe(true);
  await command.deliver();
  expect(command.received(origin)).toEqual(["Working"]);
  expect(await tasks()).toMatchObject([{ delegationId: work.delegationId, status: "progress" }]);
});

test("reports from different projects with one request ID and label stay distinguishable", () => {
  const first = homeReportSubject("question", "client", "build-1", "home-" + "a".repeat(64));
  const second = homeReportSubject("question", "client", "build-1", "home-" + "b".repeat(64));
  expect(first).not.toBe(second);
  const long = homeReportSubject(
    "completed",
    "x".repeat(300),
    "y".repeat(128),
    "home-" + "c".repeat(64),
  );
  expect(long.length).toBeLessThanOrEqual(200);
  expect(long).toEndWith("#cccccc");
});

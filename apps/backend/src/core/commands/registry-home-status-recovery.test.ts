import { afterEach, expect, spyOn, test } from "bun:test";
import { AgentMailError } from "@orkestrator/protocol/agent-mail";
import { receiveHomeStatusReply } from "../nodes/index.js";
import type { HomeStatusRound } from "../storage/index.js";
import {
  disposeStatusFleets,
  setupStatusFleet as setup,
} from "./registry-home-status-test-support.js";

/** Status questions when mail, turns, clocks or projects change underneath them. */

afterEach(disposeStatusFleets);

type Fleet = Awaited<ReturnType<typeof setup>>;

const updates = (fleet: Fleet) => fleet.command.received(fleet.origin);

const mute = (fleet: Fleet, mutedInbound: boolean) =>
  fleet.command.storage.updateAgentMailboxPolicy(fleet.origin.environmentId, fleet.origin.tabId, {
    mutedInbound,
  });

const newest = async (fleet: Fleet): Promise<HomeStatusRound> =>
  (await fleet.command.storage.homeStatusRounds.listHomeStatusRounds()).at(-1)!;

/** The project's reply, as its machine's link hands it over at `now`. */
async function receive(fleet: Fleet, name: string, body: string, now: number) {
  const { targets } = await newest(fleet);
  const target = targets.find((row) => row.projectId === fleet.project(name).id)!;
  return receiveHomeStatusReply(
    fleet.command.storage,
    target.nodeId,
    {
      projectId: target.projectId,
      delegationId: target.questionId,
      originalMessageId: "mail",
      reportId: target.questionId,
      status: "completed",
      reporter: { coordinatorId: "c", conversationId: "m", mailboxIncarnationId: "b" },
    },
    body,
    now,
  );
}

test("an update that cannot be mailed holds back no question and no reply, and arrives once", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("leaf", "beta");
  const alpha = { scope: "named", keys: [fleet.project("alpha").key] };
  await fleet.ask(alpha);
  await mute(fleet, true);
  // The reply is stored although the update it completes is refused.
  expect(await fleet.reply("alpha", "First answer")).toEqual({ placement: "received" });
  expect((await newest(fleet)).updatePending).toBe(true);
  await fleet.command.finishTurn(await fleet.actor("alpha"));

  expect(
    await fleet.ask({ requestId: "status-2", question: "And beta?", scope: "every" }),
  ).toMatchObject({ status: "waiting", requestId: "status-2" });
  await fleet.command.deliver();
  expect((await fleet.questions("alpha")).map((mail) => mail.body)).toEqual([
    "What is the status?",
    "And beta?",
  ]);
  expect((await fleet.questions("beta")).map((mail) => mail.body)).toEqual(["And beta?"]);
  expect(updates(fleet)).toEqual([]);

  await mute(fleet, false);
  await fleet.later(10_000);
  await fleet.later(10_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([expect.stringContaining("> First answer")]);
});

test("a newer user turn, or another machine filter, during discovery admits no question", async () => {
  for (const change of [
    { lastTurnStartedAt: "2026-12-01T10:05:00.000Z" },
    { homeMachineFilter: ["bk_leaf"] },
  ]) {
    const fleet = await setup();
    await fleet.addProject("leaf", "beta");
    await fleet.setHome({ lastTurnStartedAt: "2026-12-01T10:00:00.000Z" });
    const portal = fleet.contexts.command.nodePortal!;
    const invokeOnNode = portal.invokeOnNode.bind(portal);
    let replaced = 0;
    portal.invokeOnNode = (async (input: never, options: never) => {
      if ((input as { command: string }).command === "get_home_status_targets") {
        replaced += 1;
        await fleet.setHome(change);
      }
      return invokeOnNode(input, options);
    }) as typeof portal.invokeOnNode;
    expect(await fleet.ask()).toMatchObject({
      status: "refused",
      message: expect.stringContaining("Nothing was sent."),
    });
    expect(replaced).toBe(1);
    expect(await fleet.command.storage.homeStatusRounds.listHomeStatusRounds()).toEqual([]);
    expect(await fleet.questions("beta")).toEqual([]);
  }
});

test("a request ID that joined an open question still replays it after it closed", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.ask();
  await fleet.ask({ requestId: "status-2" });
  await fleet.reply("alpha", "Fine");
  await fleet.command.restart();
  fleet.startSender();
  expect(await fleet.ask({ requestId: "status-2" })).toMatchObject({
    replayed: true,
    status: "complete",
    requestId: "status-1",
  });
  expect(await fleet.update({ requestId: "status-2" })).toMatchObject({
    status: "complete",
    projects: [{ untrustedReply: "Fine" }],
  });
  expect(await fleet.questions("alpha")).toHaveLength(1);
});

test("a reply after the deadline is late even before a pass has closed the round", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("leaf", "beta");
  await fleet.ask();
  await fleet.later(0);
  const { deadline } = await newest(fleet);
  expect(await receive(fleet, "alpha", "In time", deadline - 1)).toEqual({ late: false });
  expect((await newest(fleet)).closedAt).toBeUndefined();
  expect(await receive(fleet, "beta", "Too late", deadline + 1)).toEqual({ late: true });
  await fleet.later(11 * 60_000);
  await fleet.command.deliver();
  const [text, ...more] = updates(fleet);
  expect(more).toEqual([]);
  expect(text).toContain("1 project replied of 2 asked");
  expect(text).toMatch(/Did not answer in time \(1\):\n- example\/beta/);
  expect(text).not.toContain("Too late");
  expect((await fleet.update()).projects).toContainEqual(
    expect.objectContaining({ project: "example/beta", late: true, untrustedReply: "Too late" }),
  );
});

test("a retried update keeps its first subject and text, and a crash after sending repeats nothing", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("leaf", "beta");
  await fleet.ask();
  await fleet.reply("alpha", "Fine");
  await mute(fleet, true);
  await fleet.later(11 * 60_000);
  const { id, update } = await newest(fleet);
  expect(update!.subject).toContain("1 project replied of 2");
  // Late, while the update still waits to be sent.
  await fleet.reply("beta", "Sorry");
  await fleet.collect();
  await mute(fleet, false);
  await fleet.later(10_000);
  const inbox = async () =>
    (
      await fleet.command.storage.getAgentMailMailbox(
        fleet.origin.environmentId,
        fleet.origin.tabId,
      )
    ).messages.filter((mail) => mail.subject?.startsWith("Status update"));
  expect((await inbox()).map(({ subject }) => subject)).toEqual([update!.subject]);
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([update!.body]);

  // The backend stopped between the send and recording it.
  const rounds = fleet.command.storage.homeStatusRounds;
  const sent = (await newest(fleet)).updateMessageId!;
  rounds.updateHomeStatusRound(id, (row) => {
    delete row.updateMessageId;
    return { ...row, updatePending: true, update: update! };
  });
  await fleet.later(10_000);
  expect(await newest(fleet)).toMatchObject({ updateMessageId: sent });
  expect((await newest(fleet)).updatePending).toBeUndefined();
  expect(await inbox()).toHaveLength(1);

  // The same, but a deleted project had its reply taken out of the text since.
  rounds.updateHomeStatusRound(id, (row) => {
    const [first] = row.targets.filter((target) => target.reply);
    delete first!.reply;
    return { ...row, updatePending: true };
  });
  await fleet.later(10_000);
  expect((await newest(fleet)).updatePending).toBeUndefined();
  expect(await inbox()).toHaveLength(1);
});

test("an update sent so long ago that its message is gone is finished, not retried for ever", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.ask({ scope: "named", keys: [fleet.project("alpha").key] });
  await mute(fleet, true);
  await fleet.reply("alpha", "Fine");
  expect((await newest(fleet)).updatePending).toBe(true);
  await mute(fleet, false);
  const send = spyOn(fleet.command.storage, "sendAgentMail").mockRejectedValue(
    new AgentMailError("already-delivered", "No longer kept", "gone"),
  );
  try {
    await fleet.later(10_000);
  } finally {
    send.mockRestore();
  }
  expect((await newest(fleet)).updatePending).toBeUndefined();
  await fleet.later(10_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([]);
});

test("a deleted project's reply leaves the waiting update and never comes back", async () => {
  const fleet = await setup();
  const { storage } = fleet.command;
  // The fleet's command node has a fixed identity; its store must own the same one.
  storage.previewServices.getPreviewBackendIdentity = async () => ({
    instanceId: "bk_command",
    created: false,
  });
  await fleet.addProject("command", "alpha");
  await fleet.addProject("command", "gamma");
  await fleet.ask();
  await mute(fleet, true);
  await fleet.reply("alpha", "Private progress");
  await fleet.reply("gamma", "Still here");
  expect((await newest(fleet)).update!.body).toContain("Private progress");

  await storage.removeProject(fleet.project("alpha").id);
  expect(JSON.stringify(await newest(fleet))).not.toContain("Private progress");
  // Queued elsewhere, or redelivered: refused, on time or late.
  await expect(receive(fleet, "alpha", "Private progress", Date.now())).rejects.toThrow(
    "does not match",
  );
  await mute(fleet, false);
  await fleet.later(10_000);
  await fleet.command.deliver();
  const [text, ...more] = updates(fleet);
  expect(more).toEqual([]);
  expect(text).toContain("> Still here");
  expect(text).not.toContain("Private progress");
  expect(text).toMatch(/- example\/alpha \(Command\): The project was deleted\./);
  expect(JSON.stringify(await fleet.update())).not.toContain("Private progress");
});

test("more than 200 coordinators are refused with a way to ask that works", async () => {
  const fleet = await setup();
  // Only listed: this machine is never contacted, and the refusal comes before any send.
  for (let index = 0; index < 201; index += 1) await fleet.addProject("old", `many-${index}`);
  const { message, status } = await fleet.ask({ scope: "every", keys: [] });
  expect(status).toBe("refused");
  expect(message).toContain("would ask 201 coordinators");
  // "every" ignores keys, so naming fewer only helps under another scope.
  expect(message).toContain("Use scope named");
  expect(fleet.routed).toEqual([]);
  expect(await fleet.update()).toMatchObject({ status: "none" });
});

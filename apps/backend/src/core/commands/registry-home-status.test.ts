import { afterEach, expect, test } from "bun:test";
import {
  DAY_MS,
  disposeStatusFleets,
  setupStatusFleet as setup,
} from "./registry-home-status-test-support.js";

afterEach(disposeStatusFleets);

type Fleet = Awaited<ReturnType<typeof setup>>;

/** Two machines, eight projects: every way a status question can end. */
async function mixedFleet() {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("command", "stale", 30);
  await fleet.addProject("command", "never", null);
  await fleet.addProject("leaf", "beta", 6);
  await fleet.addProject("leaf", "slow", 1);
  await fleet.addProject("leaf", "dormant", 8);
  await fleet.addProject("old", "legacy");
  await fleet.addProject("away", "gone");
  return fleet;
}

const updates = (fleet: Fleet) => fleet.command.received(fleet.origin);

test("one request covers replied, offline, inactive, timed-out and older-version projects on two machines", async () => {
  const fleet = await mixedFleet();
  const answer = await fleet.ask();
  expect(answer).toMatchObject({ status: "waiting", requestId: "status-1", total: 8 });
  expect(await fleet.states()).toEqual({
    alpha: "waiting-for-reply",
    beta: "waiting-for-reply",
    slow: "waiting-for-reply",
    stale: "not-asked",
    never: "not-asked",
    dormant: "not-asked",
    legacy: "unsupported-version",
    gone: "offline",
  });
  for (const name of ["alpha", "beta", "slow"])
    expect((await fleet.questions(name)).map((mail) => mail.body)).toEqual(["What is the status?"]);
  for (const name of ["stale", "never", "dormant"]) expect(await fleet.questions(name)).toEqual([]);
  // Nothing was sent to the older machine or the one that is away.
  expect(fleet.routed.filter((call) => call.command === "deliver_home_status_question")).toEqual([
    expect.objectContaining({ nodeId: "bk_leaf" }),
    expect.objectContaining({ nodeId: "bk_leaf" }),
  ]);

  await fleet.reply("alpha", "Importer merged. Waiting on you: pick a date format.");
  await fleet.reply("beta", "Tests are red.");
  expect(await fleet.collect()).toBe(true);
  // Reading shows who is left, and sends nothing.
  const sent = fleet.routed.length;
  expect(await fleet.states()).toMatchObject({
    alpha: "replied",
    beta: "replied",
    slow: "waiting-for-reply",
  });
  expect(fleet.routed).toHaveLength(sent);
  await fleet.later(9 * 60_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([]);

  await fleet.later(2 * 60_000);
  await fleet.command.deliver();
  const [text, ...more] = updates(fleet);
  expect(more).toEqual([]);
  expect(text).toContain("2 projects replied of 3 asked");
  expect(text).toContain(
    "example/alpha (Command) replied:\n> Importer merged. Waiting on you: pick a date format.",
  );
  expect(text).toContain("example/beta (Build) replied:\n> Tests are red.");
  expect(text).toMatch(/Did not answer in time \(1\):\n- example\/slow \(Build\)/);
  expect(text).toMatch(/Machine offline \(1\):\n- example\/gone \(Laptop\)/);
  expect(text).toMatch(/nothing sent \(1\):\n- example\/legacy \(Older\)/);
  expect(text).toMatch(/Not asked: inactive for the last 7 days \(3\)/);
  const day = new Date(Date.now() - 30 * DAY_MS).toISOString().slice(0, 10);
  expect(text).toContain(`example/stale (Command): last active ${day}`);
  expect(text).toContain("example/never (Command): no recorded activity");

  // Late: readable and marked, without a second update.
  await fleet.reply("slow", "Sorry, was mid-build.");
  expect(await fleet.collect()).toBe(true);
  await fleet.later(60_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toHaveLength(1);
  const late = (await fleet.update()).projects.find((row: any) => row.project.endsWith("slow"));
  expect(late).toMatchObject({
    state: "replied",
    late: true,
    untrustedReply: "Sorry, was mid-build.",
  });
});

test("the update comes as soon as everyone has replied, once", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("leaf", "beta");
  await fleet.ask();
  await fleet.reply("alpha", "Fine");
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([]);
  await fleet.reply("beta", "Also fine");
  await fleet.collect();
  await fleet.later(10_000);
  await fleet.later(10_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toHaveLength(1);
  expect(await fleet.update()).toMatchObject({ status: "complete", counts: { replied: 2 } });
});

test("a named inactive project is asked with the active ones, and every asks them all, a few at a time", async () => {
  const fleet = await mixedFleet();
  await fleet.ask({ keys: [fleet.project("stale").key] });
  expect(await fleet.states()).toMatchObject({
    stale: "waiting-for-reply",
    never: "not-asked",
    dormant: "not-asked",
  });
  for (let index = 0; index < 6; index += 1) await fleet.addProject("command", `more-${index}`, 90);
  fleet.load.max = 0;
  await fleet.ask({ requestId: "status-all", scope: "every" });
  const states = await fleet.states();
  expect(states).toMatchObject({
    never: "waiting-for-reply",
    dormant: "waiting-for-reply",
    "more-5": "waiting-for-reply",
    legacy: "unsupported-version",
    gone: "offline",
  });
  expect(fleet.load.max).toBeGreaterThan(1);
  expect(fleet.load.max).toBeLessThanOrEqual(4);
});

test("named asks only those projects, and an unknown key sends nothing", async () => {
  const fleet = await mixedFleet();
  expect(
    await fleet.ask({ scope: "named", keys: ["github.com/example/alpha", "github.com/x/y"] }),
  ).toMatchObject({ status: "refused", unknownKeys: ["github.com/x/y"] });
  expect(await fleet.questions("alpha")).toEqual([]);
  await fleet.ask({ scope: "named", keys: [fleet.project("alpha").key] });
  expect(await fleet.states()).toEqual({ alpha: "waiting-for-reply" });
});

test("a call outside the user's own turn is refused and nothing is sent", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.setHome({ lastTurnOrigin: "mail" });
  expect(await fleet.ask()).toMatchObject({ status: "refused" });
  await fleet.setHome({ lastTurnOrigin: "user" });
  for (const state of ["idle", "unknown"] as const) {
    fleet.homeTurn.state = state;
    expect(await fleet.ask()).toMatchObject({ status: "refused" });
  }
  fleet.homeTurn.state = "working";
  expect(await fleet.ask({ conversationId: "side" })).toMatchObject({ status: "refused" });
  expect(await fleet.update()).toMatchObject({ status: "none" });
  expect(await fleet.questions("alpha")).toEqual([]);
});

test("retries, a lost confirmation and a restart never ask a coordinator twice", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("leaf", "beta");
  fleet.link.dropReply = true;
  await fleet.ask();
  expect(await fleet.states()).toEqual({ alpha: "waiting-for-reply", beta: "sending" });
  // The backend restarts before the leaf's answer was ever confirmed.
  await fleet.command.restart();
  fleet.startSender();
  fleet.link.dropReply = false;
  await fleet.later(31_000);
  expect(await fleet.states()).toEqual({
    alpha: "waiting-for-reply",
    beta: "waiting-for-reply",
  });
  expect(await fleet.ask()).toMatchObject({ replayed: true });
  // The model lost the request ID while the round is open.
  expect(await fleet.ask({ requestId: "status-2" })).toMatchObject({
    replayed: true,
    requestId: "status-1",
  });
  expect(await fleet.ask({ question: "Something else?" })).toMatchObject({ status: "refused" });
  // Even once the user's turn is over, a retry only confirms.
  await fleet.setHome({ lastTurnOrigin: "mail" });
  expect(await fleet.ask()).toMatchObject({ replayed: true });
  for (const name of ["alpha", "beta"]) expect(await fleet.questions(name)).toHaveLength(1);
});

test("a machine that drops after the list was read is tried again, then reported offline", async () => {
  const fleet = await setup();
  await fleet.addProject("leaf", "beta");
  fleet.link.leafDown = true;
  await fleet.ask({ scope: "every" });
  expect(await fleet.states()).toEqual({ beta: "sending" });
  await fleet.later(16_000);
  await fleet.later(16_000);
  expect(await fleet.states()).toEqual({ beta: "offline" });
  expect(await fleet.questions("beta")).toEqual([]);
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([expect.stringContaining("Machine offline (1)")]);
});

test("a coordinator that cannot start is reported with a fixed reason", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  const { id } = fleet.project("alpha");
  await fleet.command.storage.coordinators.mutateCoordinatorWorkspace(id, (ws) => ({
    ...ws!,
    lifecycleState: "paused",
  }));
  await fleet.ask({ scope: "every" });
  const row = (await fleet.update()).projects[0];
  expect(row).toMatchObject({ state: "could-not-start", reason: expect.any(String) });
  expect(await fleet.questions("alpha")).toEqual([]);
});

test("one reply per question; a different second one and one that is too long are refused", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.addProject("leaf", "beta");
  await fleet.ask();
  await expect(Promise.resolve(fleet.reply("alpha", "x".repeat(4097)))).rejects.toThrow("4 KiB");
  await fleet.reply("alpha", "First");
  await fleet.reply("alpha", "First");
  await expect(Promise.resolve(fleet.reply("alpha", "Second"))).rejects.toThrow("already answered");
  await fleet.reply("beta", "Remote");
  await expect(Promise.resolve(fleet.reply("beta", "Changed"))).rejects.toThrow();
  await fleet.collect();
  expect((await fleet.update()).projects.map((row: any) => row.untrustedReply)).toEqual([
    "First",
    "Remote",
  ]);
});

test("a delegated request is not a status question, and neither answers the other", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  const work = await fleet.homeCall("delegate_home_project_work", {
    key: fleet.project("alpha").key,
    requestId: "build-1",
    instructions: "Add import",
  });
  await expect(
    Promise.resolve(fleet.reply("alpha", "Done", String(work.messageId))),
  ).rejects.toThrow("original Orkestrator request");
  await fleet.command.finishTurn(await fleet.actor("alpha"));
  await fleet.ask();
  await fleet.command.deliver();
  const { id } = fleet.project("alpha");
  const ws = (await fleet.command.storage.coordinators.getCoordinatorWorkspace(id))!;
  const main = ws.conversations[0]!;
  await expect(
    Promise.resolve(
      fleet.commands.get("report_home_project_work")!(
        {
          projectId: id,
          coordinatorId: ws.id,
          conversationId: main.id,
          mailboxIncarnationId: main.mailboxIncarnationId,
          messageId: (await fleet.questions("alpha"))[0]!.messageId,
          requestId: "r",
          status: "completed",
          body: "Done",
        },
        fleet.contexts.command,
      ),
    ),
  ).rejects.toThrow("original Orkestrator request");
});

test("a status question is delivered alone and never steered into a running turn", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  const alpha = await fleet.actor("alpha");
  fleet.command.startTurn(alpha);
  await fleet.homeCall("delegate_home_project_work", {
    key: fleet.project("alpha").key,
    requestId: "build-1",
    instructions: "Add import",
  });
  await fleet.ask();
  const inbox = await fleet.command.storage.getAgentMailMailbox(alpha.environmentId, alpha.tabId);
  const question = inbox.messages.find((mail) => mail.subject?.startsWith("Status question"))!;
  // The user pressing Deliver now must not put it into the running turn either.
  await fleet.command.storage.retryAgentMailInject(alpha.environmentId, alpha.tabId, question.id, {
    steer: true,
  });
  await fleet.command.deliver();
  expect(fleet.command.steered(alpha)).toEqual([]);
  await fleet.command.finishTurn(alpha);
  await fleet.command.finishTurn(alpha);
  expect(fleet.command.carriers(alpha).map((turn) => turn.map((mail) => mail.body))).toEqual([
    ["Add import"],
    ["What is the status?"],
  ]);
});

test("answering a status question does not make an inactive project look active", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "stale", 30);
  const { id } = fleet.project("stale");
  const previousTurnStartedAt = new Date(Date.now() - 30 * DAY_MS).toISOString();
  await fleet.command.storage.coordinators.mutateCoordinatorWorkspace(id, (ws) => ({
    ...ws!,
    conversations: ws!.conversations.map((c) => ({
      ...c,
      lastTurnStartedAt: new Date().toISOString(),
      statusTurn: { previousTurnStartedAt },
    })),
  }));
  // Nobody to ask: the answer itself is complete, and no mail follows.
  expect(await fleet.ask()).toMatchObject({
    status: "complete",
    projects: [{ state: "not-asked", lastActiveAt: previousTurnStartedAt }],
  });
  await fleet.later(60_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toEqual([]);
});

test("the combined update can be acknowledged, and a replaced conversation never receives it", async () => {
  const fleet = await setup();
  await fleet.addProject("command", "alpha");
  await fleet.ask();
  await fleet.reply("alpha", "Fine");
  await fleet.command.deliver();
  const [mail] = fleet.command.carriers(fleet.origin).flat();
  expect(await fleet.homeCall("ack_home_project_update", { messageId: mail!.messageId })).toEqual({
    acknowledged: true,
  });
  await fleet.command.finishTurn(fleet.origin);
  await fleet.ask({ requestId: "status-2", question: "And now?" });
  await fleet.setHome({ mailboxIncarnationId: "replacement" });
  await fleet.later(11 * 60_000);
  await fleet.command.deliver();
  expect(updates(fleet)).toHaveLength(1);
});

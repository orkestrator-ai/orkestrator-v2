import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { coordinatorMainConversation } from "@orkestrator/protocol/coordinator";
import {
  parseStandingInstruction,
  standingInstructionEndTold,
} from "@orkestrator/protocol/coordinator-standing-instruction";
import { standingWakeNotice } from "@orkestrator/protocol/coordinator-standing-wake";
import { MailWorld } from "../agent-mail-world-test-support.js";
import { readStandingInstructionNotice } from "../coordinator/context-reads.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { registrarFrom } from "./registry-contracts.js";
import { registerCoordinatorStandingInstructionCommands } from "./registry-coordinator-standing.js";

let world: MailWorld;
let context: CommandContext;
let scope: Record<string, unknown>;
let turnState: string;
const commands = new Map<string, CommandHandler>();
registerCoordinatorStandingInstructionCommands(
  registrarFrom((name, handler) => commands.set(name, handler)),
);
const run = async <T>(name: string, args: Record<string, unknown>) =>
  (await commands.get(name)!(args, context)) as T;

/** The user's running turn began a minute ago. */
const USER_TURN_AT = new Date(Date.now() - 60_000).toISOString();

async function main() {
  const workspace = await world.storage.coordinators.getCoordinatorWorkspace(world.projectId);
  return coordinatorMainConversation(workspace!)!;
}

async function mainConversation(fields: Record<string, unknown>) {
  await world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
    ...workspace!,
    conversations: workspace!.conversations.map((conversation) => ({ ...conversation, ...fields })),
  }));
}

beforeEach(async () => {
  world = await MailWorld.create();
  turnState = "working";
  const { workspace } = await world.coordinator.ensure(world.projectId);
  const conversation = coordinatorMainConversation(workspace)!;
  await world.coordinator.assignConversationAgent(world.projectId, conversation.id, "codex");
  await mainConversation({ lastTurnOrigin: "user", lastTurnStartedAt: USER_TURN_AT });
  scope = {
    projectId: world.projectId,
    coordinatorId: workspace.id,
    conversationId: conversation.id,
  };
  context = {
    storage: world.storage,
    coordinators: world.coordinator,
    nativeAgents: { sessionTurnActivitySnapshot: () => turnState },
  } as unknown as CommandContext;
});
afterEach(() => world.close());

const save = (input: Record<string, unknown> = {}) =>
  run<{ outcome: string; summary?: string; endsAt?: string; timeZoneUsed?: string }>(
    "set_coordinator_standing_instruction",
    {
      scope,
      input: {
        action: "save",
        text: "Build all the tickets tonight.",
        summary: "Build the backlog overnight",
        ...input,
      },
    },
  );
const finish = () =>
  run<{ outcome: string }>("set_coordinator_standing_instruction", {
    scope,
    input: { action: "finish" },
  });
const stored = async () => parseStandingInstruction((await main()).standingInstruction);
/** The user clears the instruction they see: the stored one, unless named. */
const clear = async (instructionId?: string) =>
  run<{ workspace: { conversations: Array<{ standingInstruction?: unknown }> } }>(
    "clear_coordinator_standing_instruction",
    {
      projectId: world.projectId,
      conversationId: scope.conversationId,
      instructionId: instructionId ?? (await stored())?.id ?? "none",
    },
  );
/** A dispatched turn carried the end, as prompt dispatch records it. */
const tell = async () => {
  const conversation = await main();
  await mainConversation({
    standingInstruction: standingInstructionEndTold(
      conversation.standingInstruction,
      conversation.standingInstruction!.id,
      new Date().toISOString(),
    ),
  });
};
/** Ends the stored instruction by the clock. */
const expire = async () =>
  mainConversation({
    standingInstruction: {
      ...(await stored())!,
      endsAt: new Date(Date.now() - 1_000).toISOString(),
    },
  });

describe("saving", () => {
  test("stores what the user asked for, since when, and from which of their turns", async () => {
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    expect(await save({ endsAt, endsWhen: "the backlog is empty" })).toMatchObject({
      outcome: "saved",
      summary: "Build the backlog overnight",
      endsAt,
    });
    expect(await stored()).toMatchObject({
      text: "Build all the tickets tonight.",
      summary: "Build the backlog overnight",
      endsAt,
      endsWhen: "the backlog is empty",
      sourceTurnStartedAt: USER_TURN_AT,
    });
    expect((await stored())?.endedAt).toBeUndefined();
  });

  test("a new one replaces the old and keeps standing since the first", async () => {
    await save();
    const first = await stored();
    await save({ text: "Build everything, and the docs.", summary: "Backlog and docs" });
    const second = await stored();
    expect(second).toMatchObject({
      text: "Build everything, and the docs.",
      summary: "Backlog and docs",
    });
    expect(second?.savedAt).toBe(first?.savedAt);
    expect(second?.changedAt).toBeTruthy();
    expect(second?.id).not.toBe(first?.id);
  });

  test("an end time without an offset is the user's local time, and the answer names the zone", async () => {
    // UTC+14, which no test machine runs in.
    await world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
      ...workspace!,
      userTimeZone: "Pacific/Kiritimati",
    }));
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const endsAt = new Date(`${day}T06:00:00+14:00`).toISOString();
    const saved = await save({ endsAt: `${day}T06:00` });
    expect(saved).toMatchObject({ outcome: "saved", endsAt });
    expect(saved.timeZoneUsed).toContain("Pacific/Kiritimati");
    expect((await stored())?.endsAt).toBe(endsAt);
  });

  test("an end time with an offset is taken as given", async () => {
    await world.storage.coordinators.mutateCoordinatorWorkspace(world.projectId, (workspace) => ({
      ...workspace!,
      userTimeZone: "Pacific/Kiritimati",
    }));
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const saved = await save({ endsAt: `${day}T06:00:00+02:00` });
    expect(saved.endsAt).toBe(`${day}T04:00:00.000Z`);
    expect(saved.timeZoneUsed).toBeUndefined();
  });

  test("with no known user zone, the answer says this machine's was used", async () => {
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    expect((await save({ endsAt: `${day}T06:00` })).timeZoneUsed).toContain("not known yet");
  });

  test("a save in the turn the user cleared it in is refused; a later user turn may save again", async () => {
    await save();
    await clear();
    const cleared = await stored();
    await expect(save()).rejects.toThrow(/user cleared the standing instruction during this turn/);
    expect(await stored()).toEqual(cleared);
    expect(readStandingInstructionNotice(await main(), Date.now())).toMatchObject({ by: "user" });

    await mainConversation({ lastTurnStartedAt: new Date(Date.now() + 1_000).toISOString() });
    expect(await save()).toMatchObject({ outcome: "saved" });
    expect(await stored()).not.toHaveProperty("endedBy");
  });

  test.each<[string, () => Promise<unknown>]>([
    ["mail started the turn", () => mainConversation({ lastTurnOrigin: "mail" })],
    [
      "a timer fired it, in the user's name",
      async () => {
        scope.turnOrigin = "user";
      },
    ],
    [
      "the turn answers a status question",
      () => mainConversation({ statusTurn: { previousTurnStartedAt: [] } }),
    ],
    [
      "the user's turn has ended",
      async () => {
        turnState = "idle";
      },
    ],
  ])("is refused when %s, with the reason and nothing stored", async (_name, arrange) => {
    await arrange();
    await expect(save()).rejects.toThrow(/only in a turn the user started/);
    expect(await stored()).toBeUndefined();
  });

  test("only the main conversation has one", async () => {
    scope.conversationId = "side-1";
    await expect(save()).rejects.toThrow(/main coordinator/);
    expect(await stored()).toBeUndefined();
  });

  test("a refused change leaves the standing one as it was", async () => {
    await save();
    await mainConversation({ lastTurnOrigin: "mail" });
    await expect(save({ summary: "Everything, forever" })).rejects.toThrow();
    expect(await stored()).toMatchObject({ summary: "Build the backlog overnight" });
  });

  test.each([
    ["an end in the past", { endsAt: "2020-01-01T00:00:00Z" }, /in the past/],
    ["an end that is not a time", { endsAt: "tonight" }, /must be a time/],
    ["no words", { text: "  " }, /text is required/],
    ["no summary", { summary: "" }, /summary is required/],
  ])("refuses %s", async (_name, input, message) => {
    await expect(save(input)).rejects.toThrow(message);
    expect(await stored()).toBeUndefined();
  });
});

describe("finishing and clearing", () => {
  test("any turn may finish it, and a finished one is not told as active", async () => {
    await save();
    await mainConversation({ lastTurnOrigin: "mail" });
    expect(await finish()).toMatchObject({ outcome: "finished" });
    expect(await stored()).toMatchObject({ endedBy: "coordinator" });
    expect(readStandingInstructionNotice(await main(), Date.now())).toBeNull();
    expect(await finish()).toEqual({ outcome: "none" });
  });

  test("the user's clear takes effect at once, and is told until a turn carried it", async () => {
    await save();
    const snapshot = await clear();
    expect(
      parseStandingInstruction(snapshot.workspace.conversations[0]?.standingInstruction),
    ).toMatchObject({
      endedBy: "user",
    });
    const notice = { kind: "ended", by: "user", summary: "Build the backlog overnight" };
    expect(readStandingInstructionNotice(await main(), Date.now())).toMatchObject(notice);
    // A turn that started since, but never carried it, changes nothing.
    await mainConversation({ lastTurnStartedAt: new Date(Date.now() + 5_000).toISOString() });
    expect(readStandingInstructionNotice(await main(), Date.now())).toMatchObject(notice);
    await tell();
    expect(readStandingInstructionNotice(await main(), Date.now())).toBeNull();
  });

  test("clearing twice, or with nothing saved, changes nothing", async () => {
    await clear();
    expect(await stored()).toBeUndefined();
    await save();
    await clear();
    const once = await stored();
    await clear();
    expect(await stored()).toEqual(once);
  });

  test("a finished one is dismissed by clearing it", async () => {
    await save();
    await finish();
    await clear();
    expect((await main()).standingInstruction).toBeUndefined();
  });

  test("dismissing one that was replaced leaves the new one active and shows it", async () => {
    await save();
    await finish();
    const seen = (await stored())!.id;
    await save({ summary: "Build the next backlog" });
    const replacement = await stored();
    const snapshot = await clear(seen);
    expect(await stored()).toEqual(replacement);
    expect(snapshot.workspace.conversations[0]?.standingInstruction).toMatchObject({
      summary: "Build the next backlog",
    });
    expect(readStandingInstructionNotice(await main(), Date.now())?.kind).toBe("active");
  });

  test("clearing one that was changed in place leaves the changed one", async () => {
    await save();
    const seen = (await stored())!.id;
    await save({ summary: "Backlog and docs" });
    await clear(seen);
    expect(readStandingInstructionNotice(await main(), Date.now())?.kind).toBe("active");
  });

  test("dismissing one whose time passed only hides it: its next turn hears of the time, once", async () => {
    await save({ endsAt: new Date(Date.now() + 60_000).toISOString() });
    await expire();
    await clear();
    expect((await stored())?.dismissedAt).toBeTruthy();
    expect((await stored())?.endedBy).toBeUndefined();
    expect(readStandingInstructionNotice(await main(), Date.now())).toMatchObject({
      kind: "ended",
      by: "time",
    });
    await tell();
    expect(readStandingInstructionNotice(await main(), Date.now())).toBeNull();
  });

  test("dismissing one whose time passed after the coordinator heard of it says nothing more", async () => {
    await save({ endsAt: new Date(Date.now() + 60_000).toISOString() });
    await expire();
    await tell();
    await clear();
    expect((await main()).standingInstruction).toBeUndefined();
    expect(readStandingInstructionNotice(await main(), Date.now())).toBeNull();
  });
});

describe("saying that everything left needs the user", () => {
  const needsUser = (text?: string) =>
    run<{ outcome: string }>("set_coordinator_standing_instruction", {
      scope,
      input: { action: "needs_user", ...(text === undefined ? {} : { text }) },
    });
  const notice = async () => standingWakeNotice(await main(), Date.now())?.notice;

  test("any turn may say it; it stands for that turn and leaves the instruction active", async () => {
    await save();
    await mainConversation({ lastTurnOrigin: "mail" });
    expect(await needsUser("Merge the five ready pull requests.")).toEqual({ outcome: "waiting" });
    expect(await notice()).toMatchObject({
      kind: "needs-user",
      text: "Merge the five ready pull requests.",
    });
    expect((await stored())?.endedAt).toBeUndefined();

    await mainConversation({ lastTurnStartedAt: new Date(Date.now() + 1_000).toISOString() });
    expect(await notice()).toBeUndefined();
  });

  test("keeps the count of wakes, and needs an active instruction and words", async () => {
    expect(await needsUser("Merge them.")).toEqual({ outcome: "none" });
    await save();
    await expect(needsUser()).rejects.toThrow(/text/);
    await expect(needsUser("x".repeat(501))).rejects.toThrow(/text/);
    const { id } = (await stored())!;
    await mainConversation({ standingWake: { instructionId: id, attempts: 2 } });
    await needsUser("Merge them.");
    expect((await main()).standingWake).toMatchObject({ instructionId: id, attempts: 2 });
  });
});

describe("the coordinators that stopped", () => {
  const listed = () => run<Array<Record<string, unknown>>>("list_stopped_coordinators", {});

  test("are listed with the reason and none of the user's words, until something changes", async () => {
    await save();
    const { id } = (await stored())!;
    const at = new Date().toISOString();
    expect(await listed()).toEqual([]);
    await mainConversation({
      standingWake: {
        instructionId: id,
        attempts: 3,
        stopped: { at, reason: "no-new-work", wakes: 3 },
      },
    });
    const rows = await listed();
    expect(rows).toEqual([
      {
        projectId: world.projectId,
        projectName: expect.any(String),
        conversationId: scope.conversationId,
        stoppedAt: at,
        reason: "no-new-work",
        wakes: 3,
      },
    ]);
    expect(JSON.stringify(rows)).not.toContain("backlog");

    // A changed instruction starts again.
    const endsAt = new Date(Date.now() + 3_600_000).toISOString();
    await save({ text: "Build everything, and the docs.", endsAt });
    expect(await listed()).toEqual([]);

    // With an end time the row says when the stop ends too: no event will.
    await mainConversation({
      standingWake: {
        instructionId: (await stored())!.id,
        attempts: 3,
        stopped: { at, reason: "no-new-work", wakes: 3 },
      },
    });
    expect(await listed()).toMatchObject([{ endsAt: (await stored())!.endsAt! }]);
  });
});

describe("what the next turn is told", () => {
  test("an active one, also from the stored record alone", async () => {
    await save();
    expect(readStandingInstructionNotice(await main(), Date.now())).toMatchObject({
      kind: "active",
      instruction: { summary: "Build the backlog overnight" },
    });
  });

  test("one whose end time passed is no longer active, and the next turn is told why", async () => {
    await save({ endsAt: new Date(Date.now() + 60_000).toISOString() });
    const conversation = await main();
    expect(readStandingInstructionNotice(conversation, Date.now())?.kind).toBe("active");
    expect(readStandingInstructionNotice(conversation, Date.now() + 120_000)).toMatchObject({
      kind: "ended",
      by: "time",
    });
  });

  test("a damaged record is no instruction", async () => {
    await mainConversation({ standingInstruction: { text: 7, summary: {} } });
    expect(readStandingInstructionNotice(await main(), Date.now())).toBeNull();
  });
});

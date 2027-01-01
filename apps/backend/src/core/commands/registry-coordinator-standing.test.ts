import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { coordinatorMainConversation } from "@orkestrator/protocol/coordinator";
import { parseStandingInstruction } from "@orkestrator/protocol/coordinator-standing-instruction";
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

const USER_TURN_AT = "2027-01-01T00:10:00.000Z";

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
  run<{ outcome: string; summary?: string; endsAt?: string }>(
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

  test("the user's clear takes effect at once, and the next turn is told once", async () => {
    await save();
    const snapshot = await run<{
      workspace: { conversations: Array<{ standingInstruction?: unknown }> };
    }>("clear_coordinator_standing_instruction", {
      projectId: world.projectId,
      conversationId: scope.conversationId,
    });
    expect(
      parseStandingInstruction(snapshot.workspace.conversations[0]?.standingInstruction),
    ).toMatchObject({
      endedBy: "user",
    });
    // The turn before the next one began when it was saved, so it is told.
    expect(readStandingInstructionNotice(await main(), Date.now())).toMatchObject({
      kind: "ended",
      by: "user",
      summary: "Build the backlog overnight",
    });
    // Once a turn has started after the clear, it is not told again.
    await mainConversation({ lastTurnStartedAt: new Date(Date.now() + 5_000).toISOString() });
    expect(readStandingInstructionNotice(await main(), Date.now() + 10_000)).toBeNull();
  });

  test("clearing twice, or with nothing saved, changes nothing", async () => {
    const clear = () =>
      run("clear_coordinator_standing_instruction", {
        projectId: world.projectId,
        conversationId: scope.conversationId,
      });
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
    await run("clear_coordinator_standing_instruction", {
      projectId: world.projectId,
      conversationId: scope.conversationId,
    });
    expect((await main()).standingInstruction).toBeUndefined();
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

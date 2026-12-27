import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { coordinatorMainConversation } from "@orkestrator/protocol/coordinator";
import type { ProjectNotesHistory } from "@orkestrator/protocol/project-notes";
import { MailWorld } from "../agent-mail-world-test-support.js";
import type { CommandContext, CommandHandler } from "./context.js";
import { registrarFrom } from "./registry-contracts.js";
import { registerProjectNotesCommands } from "./registry-project-notes.js";

let world: MailWorld;
let context: CommandContext;
let scope: Record<string, unknown>;
let turnState: string;
const commands = new Map<string, CommandHandler>();
registerProjectNotesCommands(registrarFrom((name, handler) => commands.set(name, handler)));
const run = async <T>(name: string, args: Record<string, unknown>) =>
  (await commands.get(name)!(args, context)) as T;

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
  const main = coordinatorMainConversation(workspace)!;
  await world.coordinator.assignConversationAgent(world.projectId, main.id, "codex");
  await mainConversation({ lastTurnOrigin: "user" });
  scope = { projectId: world.projectId, coordinatorId: workspace.id, conversationId: main.id };
  context = {
    storage: world.storage,
    nativeAgents: { sessionTurnActivitySnapshot: () => turnState },
    nodes: { selfProfile: async () => ({ displayName: "Desk" }) },
  } as unknown as CommandContext;
  world.storage.kanban.commitNotes(world.projectId, "one", 0);
});
afterEach(() => world.close());

const save = (args: Record<string, unknown> = {}) =>
  run<{ conflict: boolean; note: { content: string; revision: number } }>(
    "save_coordinator_project_notes",
    { scope, content: "two", expectedRevision: 1, ...args },
  );

describe("the coordinator's save", () => {
  test("shows as the coordinator's, with the earlier text readable and restorable", async () => {
    expect(await save()).toMatchObject({ conflict: false, note: { content: "two", revision: 2 } });
    const history = await run<ProjectNotesHistory>("list_project_notes_versions", {
      projectId: world.projectId,
    });
    expect(history.current).toMatchObject({ savedBy: "coordinator", machineName: "Desk" });
    expect(history.versions).toMatchObject([
      { revision: 1, savedBy: "user", machineName: "Desk", length: 3 },
    ]);
    expect(history.versions[0]).not.toHaveProperty("content");
    const versionId = history.versions[0]!.id;
    expect(
      await run("get_project_notes_version", { projectId: world.projectId, versionId }),
    ).toMatchObject({ content: "one" });
    expect(
      await run("restore_project_notes_version", {
        projectId: world.projectId,
        versionId,
        expectedRevision: 2,
      }),
    ).toMatchObject({ conflict: false, note: { content: "one", revision: 3, savedBy: "user" } });
  });

  test("a stale revision changes nothing and returns the current text", async () => {
    await save();
    expect(await save({ content: "three" })).toMatchObject({
      conflict: true,
      note: { content: "two", revision: 2 },
    });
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
    [
      "another conversation asks",
      async () => {
        scope.conversationId = "side-1";
      },
    ],
    [
      "the scope names another project",
      async () => {
        scope.projectId = "other-project";
      },
    ],
  ])("is refused when %s, with nothing changed", async (_name, arrange) => {
    await arrange();
    await expect(save()).rejects.toThrow();
    expect(await world.storage.kanban.getProjectNotes(world.projectId)).toMatchObject({
      content: "one",
      revision: 1,
    });
  });
});

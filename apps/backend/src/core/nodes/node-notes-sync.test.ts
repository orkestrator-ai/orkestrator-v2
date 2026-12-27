import { afterEach, describe, expect, test } from "bun:test";
import type { AnyCommandDef } from "@orkestrator/protocol/contract/command";
import { UnknownCommandError } from "@orkestrator/protocol/contract/errors";
import { repositoryHint } from "@orkestrator/protocol/node-summaries";
import { PROJECT_NOTES_LIMITS } from "@orkestrator/protocol/project-notes";
import { RESOURCE_CHANGED_EVENT } from "@orkestrator/protocol/resource-events";

import type { CommandContext, CommandHandler } from "../commands/context.js";
import { registrarFrom } from "../commands/registry-contracts.js";
import { registerProjectNotesCommands } from "../commands/registry-project-notes.js";
import { createProject, type StorageService } from "../storage/service.js";
import { NodeNotesSync, type NotesSyncLink } from "./node-notes-sync.js";
import { cleanupFleets, COMMAND_ID, REPO, storageIn } from "./node-ticket-sync-test-support.js";

/**
 * Notes sync between a command node and its leaves, each a real storage
 * service in its own data directory, over an in-process link that runs the
 * leaf's real commands.
 */

const disposers: Array<() => void> = [];
afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  await cleanupFleets();
});

async function machine(nodeId: string, displayName: string) {
  const storage = await storageIn(nodeId);
  const project = await storage.addProject(createProject(REPO));
  const handlers = new Map<string, CommandHandler>();
  registerProjectNotesCommands(registrarFrom((name, handler) => handlers.set(name, handler)));
  const context = {
    storage,
    nodes: { listControllers: () => [{ controllerId: COMMAND_ID, displayName: "Desk" }] },
  } as unknown as CommandContext;
  const state = {
    nodeId,
    displayName,
    storage,
    projectId: project.id,
    received: [] as string[],
    older: false,
    loseAnswerTo: null as string | null,
    beforeApply: null as (() => void) | null,
    link: null as unknown as NotesSyncLink & { connected: boolean },
  };
  state.link = {
    connected: true,
    async invokeCommand(def: AnyCommandDef, args: unknown) {
      if (!state.link.connected) throw new Error("fetch failed");
      state.received.push(def.name);
      if (state.older) {
        throw new UnknownCommandError({
          command: def.name,
          message: `Unknown command: ${def.name}`,
        });
      }
      if (def.name === "apply_project_notes_sync") {
        state.beforeApply?.();
        state.beforeApply = null;
      }
      const result = await handlers.get(def.name)!(
        structuredClone(args) as Record<string, unknown>,
        context,
      );
      if (state.loseAnswerTo === def.name) {
        state.loseAnswerTo = null;
        throw new Error("connection lost");
      }
      return structuredClone(result) as never;
    },
  };
  return state;
}

type Machine = Awaited<ReturnType<typeof machine>>;

async function fleet(...names: string[]) {
  const command = await storageIn("command");
  const project = await command.addProject(createProject(REPO));
  const leaves: Machine[] = [];
  for (const name of names.length ? names : ["Laptop"]) {
    leaves.push(await machine(`bk_${name.toLowerCase()}`, name));
  }
  const sync = new NodeNotesSync({
    selfId: async () => COMMAND_ID,
    selfName: async () => "Desk",
    link: (nodeId) => leaves.find((leaf) => leaf.nodeId === nodeId)?.link ?? null,
    nodes: async () =>
      Promise.all(
        leaves.map(async (leaf) => ({
          nodeId: leaf.nodeId,
          displayName: leaf.displayName,
          available: leaf.link.connected,
          projects: (await leaf.storage.loadProjects()).map((entry) => ({
            projectId: entry.id,
            repositoryHint: repositoryHint(entry.gitUrl) ?? undefined,
          })) as Array<{ projectId: string; repositoryHint?: string }>,
        })),
      ),
    localProjects: () => command.loadProjects(),
    notes: command.kanban.projectNotes,
    isCommandNode: () => true,
    debounceMs: 1,
    retryDelayMs: 60_000,
  });
  disposers.push(() => sync.dispose());
  const syncAll = () => Promise.all(leaves.map((leaf) => sync.sync(leaf.nodeId)));
  return { command, projectId: project.id, leaves, leaf: leaves[0]!, sync, syncAll };
}

const text = async (storage: StorageService, projectId: string) =>
  (await storage.kanban.getProjectNotes(projectId)).content;
const versions = (storage: StorageService, projectId: string) =>
  storage.kanban.projectNotes.history(projectId).versions;
const save = (storage: StorageService, projectId: string, content: string) =>
  storage.kanban.commitNotes(
    projectId,
    content,
    storage.kanban.projectNotes.get(projectId).revision,
  );

describe("project notes sync", () => {
  test("copies the only notes there are, in either direction", async () => {
    const down = await fleet();
    save(down.command, down.projectId, "from the desk");
    await down.syncAll();
    expect(await down.leaf.storage.kanban.getProjectNotes(down.leaf.projectId)).toMatchObject({
      content: "from the desk",
      machine: { nodeId: COMMAND_ID, name: "Desk" },
    });

    const up = await fleet();
    save(up.leaf.storage, up.leaf.projectId, "from the laptop");
    await up.syncAll();
    expect(await up.command.kanban.getProjectNotes(up.projectId)).toMatchObject({
      content: "from the laptop",
      machine: { nodeId: "bk_laptop", name: "Laptop" },
    });
    expect(versions(up.command, up.projectId)).toEqual([]);
  });

  test("a save on one machine reaches every other one", async () => {
    const { command, projectId, leaves, sync, syncAll } = await fleet("Laptop", "Server");
    save(command, projectId, "one");
    await syncAll();
    const unsubscribe = command.addResourceChangeListener((change) => {
      if (change.resource === "project-notes") sync.noteLocalChange(change.id);
    });
    const [laptop, server] = leaves as [Machine, Machine];
    save(laptop.storage, laptop.projectId, "two");
    sync.handleNodeEvent(
      RESOURCE_CHANGED_EVENT,
      { resource: "project-notes", id: laptop.projectId },
      laptop.nodeId,
    );
    for (let wait = 0; wait < 200; wait += 1) {
      if ((await text(server.storage, server.projectId)) === "two") break;
      await Bun.sleep(5);
    }
    unsubscribe();
    expect(await text(command, projectId)).toBe("two");
    expect(await text(server.storage, server.projectId)).toBe("two");
    // Every machine keeps what the save replaced; nobody has to choose.
    for (const [storage, id] of [
      [command, projectId],
      [server.storage, server.projectId],
    ] as const) {
      expect(versions(storage, id)).toMatchObject([{ content: "one" }]);
      expect(versions(storage, id)[0]).not.toHaveProperty("conflict");
    }
  });

  test("a machine that was offline catches up, both ways", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "one");
    await syncAll();
    leaf.link.connected = false;
    save(command, projectId, "two");
    await syncAll();
    expect(await text(leaf.storage, leaf.projectId)).toBe("one");
    leaf.link.connected = true;
    await syncAll();
    expect(await text(leaf.storage, leaf.projectId)).toBe("two");

    leaf.link.connected = false;
    save(leaf.storage, leaf.projectId, "three");
    leaf.link.connected = true;
    await syncAll();
    expect(await text(command, projectId)).toBe("three");
  });

  test("two different notes at the first sync are both kept, and the user is asked", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "desk notes");
    save(leaf.storage, leaf.projectId, "laptop notes");
    await syncAll();
    await syncAll();
    expect(await text(command, projectId)).toBe("desk notes");
    expect(await text(leaf.storage, leaf.projectId)).toBe("desk notes");
    expect(versions(command, projectId)).toMatchObject([
      { content: "laptop notes", conflict: true, machine: { name: "Laptop" } },
    ]);
    expect(versions(leaf.storage, leaf.projectId)).toMatchObject([
      { content: "laptop notes", conflict: true },
    ]);
    // Choosing the other text is a save like any other, and reaches both.
    command.kanban.projectNotes.restore(projectId, versions(command, projectId)[0]!.id, 1);
    await syncAll();
    expect(await text(leaf.storage, leaf.projectId)).toBe("laptop notes");
    // Settled on both machines, also once the notes move on.
    save(command, projectId, "later notes");
    await syncAll();
    expect(await text(leaf.storage, leaf.projectId)).toBe("later notes");
    for (const [storage, id] of [
      [command, projectId],
      [leaf.storage, leaf.projectId],
    ] as const) {
      expect(versions(storage, id).some((version) => version.conflict)).toBe(false);
      expect(await storage.kanban.getProjectNotes(id)).not.toHaveProperty("undecided");
    }
  });

  test("a lost answer costs neither text and asks for no choice", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "one");
    await syncAll();
    save(command, projectId, "two");
    leaf.loseAnswerTo = "apply_project_notes_sync";
    await syncAll();
    // The next pass finds that "two" had arrived after all.
    await syncAll();
    save(leaf.storage, leaf.projectId, "three");
    await syncAll();
    expect(await text(command, projectId)).toBe("three");
    expect(versions(command, projectId).some((version) => version.conflict)).toBe(false);
  });

  test("a text restored on the leaf after a lost answer is offered, not overwritten", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "one");
    await syncAll();
    save(command, projectId, "two");
    leaf.loseAnswerTo = "apply_project_notes_sync";
    await syncAll();
    const [earlier] = versions(leaf.storage, leaf.projectId);
    expect(earlier).toMatchObject({ content: "one" });
    leaf.storage.kanban.projectNotes.restore(leaf.projectId, earlier!.id, 2);
    await syncAll();
    for (const [storage, id] of [
      [command, projectId],
      [leaf.storage, leaf.projectId],
    ] as const) {
      expect(await storage.kanban.getProjectNotes(id)).toMatchObject({
        content: "two",
        undecided: 1,
      });
      expect(versions(storage, id).filter((version) => version.conflict)).toMatchObject([
        { content: "one" },
      ]);
    }
  });

  test("an edit here after a lost answer follows without a choice", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "one");
    await syncAll();
    save(command, projectId, "two");
    leaf.loseAnswerTo = "apply_project_notes_sync";
    await syncAll();
    save(command, projectId, "three");
    await syncAll();
    expect(await text(leaf.storage, leaf.projectId)).toBe("three");
    expect(versions(command, projectId).some((version) => version.conflict)).toBe(false);
    expect(versions(leaf.storage, leaf.projectId).some((version) => version.conflict)).toBe(false);
  });

  test.each(["here", "on the leaf"])(
    "a text over the limit %s is not sent until it is shortened",
    async (where) => {
      const { command, projectId, leaf, syncAll } = await fleet();
      save(command, projectId, "shared");
      await syncAll();
      const [long, longId, short, shortId] =
        where === "here"
          ? ([command, projectId, leaf.storage, leaf.projectId] as const)
          : ([leaf.storage, leaf.projectId, command, projectId] as const);
      // Written before saves had a limit; a save refuses it now.
      const content = "x".repeat(PROJECT_NOTES_LIMITS.maxChars + 1);
      long.kanban.projectNotes.applyShared(
        longId,
        { content },
        { expectedRevision: 1, conflict: false },
      );
      leaf.received.length = 0;
      await syncAll();
      expect(leaf.received).toEqual(["get_project_notes_sync"]);
      expect((await text(long, longId)).length).toBe(content.length);
      expect(await text(short, shortId)).toBe("shared");
      expect(versions(short, shortId)).toEqual([]);
      save(long, longId, "short again");
      await syncAll();
      expect(await text(short, shortId)).toBe("short again");
    },
  );

  test("an edit made on the leaf while its new text is on the way is not overwritten", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "one");
    await syncAll();
    save(command, projectId, "two");
    leaf.beforeApply = () => save(leaf.storage, leaf.projectId, "typed just now");
    await syncAll();
    expect(await text(command, projectId)).toBe("two");
    expect(versions(command, projectId)).toMatchObject([
      { content: "typed just now", conflict: true },
      { content: "one" },
    ]);
    expect(await text(leaf.storage, leaf.projectId)).toBe("two");
  });

  test("an unchanged text is not sent again", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "one");
    await syncAll();
    leaf.received.length = 0;
    await syncAll();
    expect(leaf.received).toEqual(["get_project_notes_sync"]);
  });

  test("an older leaf is sent nothing and keeps its notes", async () => {
    const { command, projectId, leaf, syncAll } = await fleet();
    save(command, projectId, "desk notes");
    save(leaf.storage, leaf.projectId, "laptop notes");
    leaf.older = true;
    await syncAll();
    expect(leaf.received).toEqual(["get_project_notes_sync"]);
    expect(await text(leaf.storage, leaf.projectId)).toBe("laptop notes");
    expect(await text(command, projectId)).toBe("desk notes");
    expect(versions(command, projectId)).toEqual([]);
  });

  test("a leaf refuses a command node that is not attached to it", async () => {
    const { leaf } = await fleet();
    await expect(
      leaf.link.invokeCommand(
        { name: "get_project_notes_sync" } as never,
        { controllerId: "bk_stranger", projectId: leaf.projectId } as never,
      ),
    ).rejects.toThrow("not attached");
  });
});

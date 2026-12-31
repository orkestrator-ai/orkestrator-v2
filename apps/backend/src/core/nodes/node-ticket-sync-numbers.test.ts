import { afterEach, describe, expect, test } from "bun:test";

import { TICKET_SYNC_FEATURES } from "@orkestrator/protocol/ticket-sync";

import { StorageService } from "../storage/service.js";
import {
  cleanupFleets,
  COMMAND_ID,
  fleet,
  LEAF_ID,
  type Fleet,
} from "./node-ticket-sync-test-support.js";

/**
 * One ticket, one number (docs/architecture/tickets.md, "Ticket numbers"): the
 * command node's number on every machine, a temporary reference on a leaf until
 * there is one. Two real storage services over the in-process link
 * (`node-ticket-sync-test-support.ts`).
 */

afterEach(cleanupFleets);

const TEMPORARY = /^temp-[a-z]+$/;

async function numbers(storage: StorageService, projectId: string): Promise<Map<string, string>> {
  const tasks = await storage.kanban.getKanbanTasks(projectId);
  const shown = new Map(tasks.map((task) => [task.id, task.ticketNumber!]));
  // On any board, at any moment, a number is one ticket's.
  expect(new Set(shown.values()).size).toBe(tasks.length);
  return shown;
}
const onCommand = (f: Fleet) => numbers(f.command, f.commandProject.id);
const onLeaf = (f: Fleet) => numbers(f.leaf, f.leafProject.id);
const create = (f: Fleet, where: "command" | "leaf", title: string) =>
  where === "command"
    ? f.command.kanban.addKanbanTask(f.commandProject.id, title, "")
    : f.leaf.kanban.addKanbanTask(f.leafProject.id, title, "");

/**
 * Makes the link behave as with a peer from before shared numbers on either
 * side: the feature is not declared and snapshots arrive without a number.
 * Answers how to update that peer.
 */
function olderPeer(f: Fleet): () => void {
  const current = f.link.invoke;
  f.link.invoke = ((name, args = {}, options) => {
    const sent = structuredClone(args) as {
      features?: string[];
      items?: Array<{ ticketNumber?: string }>;
    };
    if (sent.features) {
      sent.features = sent.features.filter((one) => one !== TICKET_SYNC_FEATURES.ticketNumbers);
    }
    if (name === "apply_ticket_sync") for (const item of sent.items ?? []) delete item.ticketNumber;
    return current(name, sent, options);
  }) as typeof current;
  return () => {
    f.link.invoke = current;
  };
}

/** Boards numbered apart, as before this change: the same tickets, other numbers. */
async function differingBoards() {
  const f = await fleet();
  const update = olderPeer(f);
  const old = [await create(f, "leaf", "Old 1"), await create(f, "leaf", "Old 2")];
  for (const title of ["C1", "C2", "C3"]) await create(f, "command", title);
  await f.sync.sync(LEAF_ID);
  await create(f, "leaf", "L1");
  await create(f, "command", "C4");
  await f.sync.sync(LEAF_ID);
  return { f, update, old };
}

describe("ticket numbers across machines", () => {
  test("tickets created on both machines while apart get one number each, the same on both", async () => {
    const f = await fleet();
    await f.sync.sync(LEAF_ID);
    f.link.connected = false;
    const mine = [await create(f, "command", "C1"), await create(f, "command", "C2")];
    const theirs = [await create(f, "leaf", "L1"), await create(f, "leaf", "L2")];
    for (const task of theirs) expect(task.ticketNumber).toMatch(TEMPORARY);
    expect([...(await onLeaf(f)).values()].every((number) => TEMPORARY.test(number))).toBe(true);

    f.link.connected = true;
    await f.sync.sync(LEAF_ID);
    const command = await onCommand(f);
    expect(await onLeaf(f)).toEqual(command);
    expect([...command.values()].map((number) => Number(number.split("-")[1])).sort()).toEqual([
      1, 2, 3, 4,
    ]);
    for (const task of mine) expect(command.get(task.id)).toBe(task.ticketNumber!);
  });

  test("the whole reference is the command node's when the stubs differ", async () => {
    const f = await fleet();
    // Another project here already has the stub this one would get.
    const other = await f.leaf.addProject({ ...f.leafProject, id: "other-project", gitUrl: "" });
    await f.leaf.kanban.addKanbanTask(other.id, "Elsewhere", "");
    await create(f, "leaf", "Before sync");
    const ticket = await create(f, "command", "Shared");
    await f.sync.sync(LEAF_ID);
    expect((await onLeaf(f)).get(ticket.id)).toBe(ticket.ticketNumber!);
  });

  test("a creation whose acknowledgement is lost is numbered once", async () => {
    const f = await fleet();
    await f.sync.sync(LEAF_ID);
    const task = await create(f, "leaf", "Once");
    f.failNext.add("ack_ticket_sync_outbox");
    expect((await f.sync.sync(LEAF_ID)).state).toBe("error");
    const given = (await onCommand(f)).get(task.id);
    expect((await onLeaf(f)).get(task.id)).toMatch(TEMPORARY);
    await f.sync.sync(LEAF_ID);
    expect(await onCommand(f)).toEqual(new Map([[task.id, given!]]));
    expect(await onLeaf(f)).toEqual(await onCommand(f));
  });

  test("a ticket only the leaf has shows no number, until it is shared", async () => {
    const f = await fleet();
    const old = await create(f, "leaf", "Old");
    const ticket = await create(f, "command", "Other");
    expect(old.ticketNumber).toBe(ticket.ticketNumber);
    await f.sync.sync(LEAF_ID);
    expect((await onLeaf(f)).get(old.id)).toMatch(TEMPORARY);
    expect((await onLeaf(f)).get(ticket.id)).toBe(ticket.ticketNumber!);

    await f.leaf.ticketSync.shareTicketsWithCommandNode(f.leafProject.id);
    await f.sync.sync(LEAF_ID);
    expect(await onLeaf(f)).toEqual(await onCommand(f));
  });

  test("an empty command board also makes the leaf's older tickets temporary", async () => {
    const f = await fleet();
    const old = await create(f, "leaf", "Old");
    await f.sync.sync(LEAF_ID);
    expect((await onLeaf(f)).get(old.id)).toMatch(TEMPORARY);
  });
});

describe("boards numbered before numbers were shared", () => {
  test("sync goes on with an older version, and settles by itself once both are updated", async () => {
    const { f, update, old } = await differingBoards();
    const command = await onCommand(f);
    const before = await onLeaf(f);
    expect([...before.values()].some((number) => TEMPORARY.test(number))).toBe(false);
    expect([...command].some(([id, number]) => before.get(id) !== number)).toBe(true);
    const contents = async () =>
      (await f.leaf.kanban.getKanbanTasks(f.leafProject.id)).map(
        ({ ticketNumber: _number, sync: _sync, ...rest }) => rest,
      );
    const kept = await contents();

    update();
    await f.sync.sync(LEAF_ID);
    expect(await onCommand(f)).toEqual(command);
    const after = await onLeaf(f);
    for (const [id, number] of command) expect(after.get(id)).toBe(number);
    for (const { id } of old) expect(after.get(id)).toMatch(TEMPORARY);
    // Only the numbers changed, and a second sync changes nothing.
    expect(await contents()).toEqual(kept);
    expect((await f.sync.sync(LEAF_ID)).sent).toBe(0);
    expect(await onLeaf(f)).toEqual(after);
  });

  test("a sync stopped halfway leaves no wrong number, and the next one finishes", async () => {
    const { f, update } = await differingBoards();
    update();
    // The features arrive; the link drops before a snapshot does.
    const invoke = f.link.invoke;
    f.link.invoke = ((name, args, options) => {
      if (name === "apply_ticket_sync") throw new Error("connection lost");
      return invoke(name, args, options);
    }) as typeof invoke;
    expect((await f.sync.sync(LEAF_ID)).state).toBe("error");
    expect([...(await onLeaf(f)).values()].every((number) => TEMPORARY.test(number))).toBe(true);

    f.link.invoke = invoke;
    await f.sync.sync(LEAF_ID);
    const after = await onLeaf(f);
    for (const [id, number] of await onCommand(f)) expect(after.get(id)).toBe(number);
  });

  test("a command node that goes back to an older version loses no ticket", async () => {
    const f = await fleet();
    await create(f, "command", "C1");
    await f.sync.sync(LEAF_ID);
    const update = olderPeer(f);
    const during = await create(f, "leaf", "Made meanwhile");
    await create(f, "command", "C2");
    await f.sync.sync(LEAF_ID);
    expect((await onLeaf(f)).size).toBe(3);
    expect((await onCommand(f)).has(during.id)).toBe(true);
    update();
    await f.sync.sync(LEAF_ID);
    expect(await onLeaf(f)).toEqual(await onCommand(f));
  });
});

describe("a leaf that changes its command node", () => {
  async function detachedLeaf() {
    const f = await fleet();
    const old = await create(f, "leaf", "Old");
    for (const title of ["C1", "C2", "C3"]) await create(f, "command", title);
    await f.sync.sync(LEAF_ID);
    f.link.connected = false;
    const waiting = await create(f, "leaf", "Never collected");
    const shared = await onCommand(f);
    await f.leaf.ticketSync.forgetTicketSyncController(COMMAND_ID);
    return { f, old, waiting, shared };
  }

  test("standalone, it keeps the numbers and goes on after the highest", async () => {
    const { f, old, waiting, shared } = await detachedLeaf();
    const own = await onLeaf(f);
    for (const [id, number] of shared) expect(own.get(id)).toBe(number);
    const stub = [...shared.values()][0]!.split("-")[0];
    expect([own.get(old.id), own.get(waiting.id)].sort()).toEqual([`${stub}-4`, `${stub}-5`]);
    expect((await create(f, "leaf", "Next")).ticketNumber).toBe(`${stub}-6`);
  });

  test("with another command node, its tickets are temporary until they are shared", async () => {
    const { f } = await detachedLeaf();
    const next = { controllerId: "bk_next", projectId: f.leafProject.id };
    const features = Object.values(TICKET_SYNC_FEATURES);
    await f.leaf.ticketSync.collectTicketSyncOutbox(next.controllerId, 0, 100, features);
    await f.leaf.ticketSync.applyTicketSync({
      ...next,
      sourceProjectId: "next-project",
      epoch: "next-epoch",
      cursor: 1,
      items: [
        {
          id: "next-ticket",
          seq: 1,
          revs: {},
          ticketNumber: "next-1",
          title: "Theirs",
          description: "",
          acceptanceCriteria: "",
          status: "backlog",
          comments: [],
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const { "next-ticket": theirs, ...rest } = Object.fromEntries(await onLeaf(f));
    expect(theirs).toBe("next-1");
    expect(Object.values(rest)).toHaveLength(5);
    for (const number of Object.values(rest)) expect(number).toMatch(TEMPORARY);
  });

  test("back with the same command node, the copies take its numbers again", async () => {
    const { f, old, waiting } = await detachedLeaf();
    const more = await create(f, "command", "C4");
    f.link.connected = true;
    await f.sync.sync(LEAF_ID);
    const own = await onLeaf(f);
    for (const [id, number] of await onCommand(f)) expect(own.get(id)).toBe(number);
    expect(own.get(more.id)).toBe(more.ticketNumber!);
    for (const { id } of [old, waiting]) expect(own.get(id)).toMatch(TEMPORARY);
  });

  test("as a command node itself, it sends its leaves numbers and never a temporary reference", async () => {
    const f = await fleet();
    const old = await create(f, "leaf", "Old");
    await f.sync.sync(LEAF_ID);
    const changes = (cursor: number, epoch?: string) =>
      f.leaf.ticketSync.ticketSyncChangesSince(f.leafProject.id, cursor, epoch);
    const first = await changes(0);
    expect(first.items).toEqual([expect.objectContaining({ id: old.id })]);
    expect(first.items[0]).not.toHaveProperty("ticketNumber");
    await f.leaf.ticketSync.forgetTicketSyncController(COMMAND_ID);
    const { ticketNumber } = (await f.leafTicket(old.id))!;
    expect((await changes(first.cursor, first.epoch)).items).toEqual([
      expect.objectContaining({ id: old.id, ticketNumber }),
    ]);
  });

  test("a project removed on the command node leaves numbered tickets", async () => {
    const f = await fleet();
    const ticket = await create(f, "command", "Shared");
    await f.sync.sync(LEAF_ID);
    const waiting = await create(f, "leaf", "Waiting");
    await f.leaf.ticketSync.ackTicketSyncOutbox(COMMAND_ID, "any", 0, [f.commandProject.id]);
    const own = await onLeaf(f);
    expect(own.get(ticket.id)).toBe(ticket.ticketNumber!);
    expect(own.get(waiting.id)).toBe(ticket.ticketNumber!.replace(/1$/, "2"));
  });
});

test("the settled numbers survive a restart without a new schema version", async () => {
  const { f, update } = await differingBoards();
  update();
  await f.sync.sync(LEAF_ID);
  const settled = await onLeaf(f);
  const reopened = new StorageService(f.leaf.getDataDir());
  await reopened.init();
  try {
    expect(await numbers(reopened, f.leafProject.id)).toEqual(settled);
  } finally {
    reopened.close?.();
  }
});

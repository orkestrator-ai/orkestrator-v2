import { afterEach, describe, expect, test } from "bun:test";

import {
  isTicketNumber,
  TICKET_SYNC_FEATURES,
  TICKET_SYNC_LIMITS,
} from "@orkestrator/protocol/ticket-sync";

import type { KanbanSyncStore } from "../storage/kanban-sync.js";
import { StorageService } from "../storage/service.js";
import type { KanbanTask } from "../storage/shared.js";
import { readStoredValue, seedStore } from "../storage/test-support.js";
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

/** A request without what versions before shared numbers do not know. */
function withoutNumbers(name: string, args: Record<string, unknown>): Record<string, unknown> {
  const sent = structuredClone(args) as {
    features?: string[];
    items?: Array<{ ticketNumber?: string }>;
  };
  if (sent.features) {
    sent.features = sent.features.filter((one) => one !== TICKET_SYNC_FEATURES.ticketNumbers);
  }
  if (name === "apply_ticket_sync") for (const item of sent.items ?? []) delete item.ticketNumber;
  return sent;
}

/**
 * Makes the command node one from before shared numbers: it does not declare
 * the feature and sends snapshots without a number. Answers how to update it.
 */
function olderCommandNode(f: Fleet): () => void {
  const current = f.link.invoke;
  f.link.invoke = ((name, args = {}, options) =>
    current(name, withoutNumbers(name, args), options)) as typeof current;
  return () => {
    f.link.invoke = current;
  };
}

/**
 * Makes the leaf one from before shared numbers: a current command node
 * declares the feature and sends the numbers, and the leaf stores neither (it
 * kept only features it knew, and its snapshot parser only fields it knew).
 * Answers how to update it.
 */
function olderLeaf(f: Fleet): () => void {
  const current = new Map(f.handlers);
  for (const name of ["collect_ticket_sync_outbox", "apply_ticket_sync"]) {
    const handler = current.get(name)!;
    f.handlers.set(name, (args, ...rest) => handler(withoutNumbers(name, args), ...rest));
  }
  return () => {
    for (const [name, handler] of current) f.handlers.set(name, handler);
  };
}

const syncStore = (storage: StorageService) =>
  readStoredValue<KanbanSyncStore>(storage.getDataDir(), "kanban-sync.json")!;

/** Forgets a board's tombstones, as when it deleted more tickets than are kept. */
function pruneTombstones(storage: StorageService, projectId: string): number {
  const store = syncStore(storage);
  const seqs = Object.values(store.tombstones).map((tombstone) => tombstone.seq);
  const prunedThrough = Math.max(...seqs);
  store.tombstones = {};
  store.prunedThrough[projectId] = prunedThrough;
  seedStore(storage.getDataDir(), "kanban-sync.json", store);
  return prunedThrough;
}

/** Boards numbered apart, as before this change: the same tickets, other numbers. */
async function differingBoards() {
  const f = await fleet();
  const update = olderCommandNode(f);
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

  test("a command node that goes back to an older version loses no ticket and leaves none temporary", async () => {
    const f = await fleet();
    const old = await create(f, "leaf", "Only here");
    const c1 = await create(f, "command", "C1");
    await f.sync.sync(LEAF_ID);
    expect((await onLeaf(f)).get(old.id)).toMatch(TEMPORARY);
    const update = olderCommandNode(f);
    const waiting = await create(f, "leaf", "Made before it collects");
    expect(waiting.ticketNumber).toMatch(TEMPORARY);
    await create(f, "command", "C2");
    await f.sync.sync(LEAF_ID);
    const during = await onLeaf(f);
    expect(during.size).toBe(4);
    for (const number of during.values()) expect(isTicketNumber(number)).toBe(true);
    expect(during.get(c1.id)).toBe(c1.ticketNumber!);
    expect((await onCommand(f)).has(waiting.id)).toBe(true);
    expect(isTicketNumber((await create(f, "leaf", "Made after it")).ticketNumber)).toBe(true);

    update();
    await f.sync.sync(LEAF_ID);
    const { [old.id]: own, ...shared } = Object.fromEntries(await onLeaf(f));
    expect(own).toMatch(TEMPORARY);
    expect(shared).toEqual(Object.fromEntries(await onCommand(f)));
  });

  test("a leaf updated after its command node takes the numbers it had ignored", async () => {
    const f = await fleet();
    const update = olderLeaf(f);
    const old = await create(f, "leaf", "Old");
    for (const title of ["C1", "C2"]) await create(f, "command", title);
    await f.sync.sync(LEAF_ID);
    const command = await onCommand(f);
    // The command node is current: it declared the feature and sent the numbers.
    const sent = (name: string) => f.requests.filter((one) => one.command === name);
    expect(sent("collect_ticket_sync_outbox")[0]!.args.features).toContain(
      TICKET_SYNC_FEATURES.ticketNumbers,
    );
    const items = sent("apply_ticket_sync")[0]!.args.items as KanbanTask[];
    expect(new Map(items.map((item) => [item.id, item.ticketNumber!]))).toEqual(command);
    // The leaf kept neither, and its cursor is past every ticket.
    expect(syncStore(f.leaf).features[COMMAND_ID]).toEqual(["images", "priority"]);
    const { cursor } = await f.leaf.ticketSync.getTicketSyncCursor(COMMAND_ID, f.leafProject.id);
    expect(cursor).toBe(2);
    const before = await onLeaf(f);
    expect([...command].some(([id, number]) => before.get(id) !== number)).toBe(true);

    update();
    await f.sync.sync(LEAF_ID);
    const { [old.id]: own, ...shared } = Object.fromEntries(await onLeaf(f));
    expect(own).toMatch(TEMPORARY);
    expect(shared).toEqual(Object.fromEntries(command));
  });

  test("a board of several pages with forgotten deletions is read to its end, once", async () => {
    const f = await fleet();
    const update = olderCommandNode(f);
    const tickets: KanbanTask[] = [];
    for (let n = 0; n <= TICKET_SYNC_LIMITS.maxBatchItems; n += 1) {
      tickets.push(await create(f, "command", `C${n}`));
    }
    const removed = await create(f, "command", "Removed");
    await f.command.kanban.deleteKanbanTask(removed.id);
    await f.sync.sync(LEAF_ID);
    // Every ticket left is older than the deletion the board forgot.
    const prunedThrough = pruneTombstones(f.command, f.commandProject.id);

    update();
    expect(await f.sync.sync(LEAF_ID)).toMatchObject({ state: "in-sync", sent: tickets.length });
    expect(await onLeaf(f)).toEqual(await onCommand(f));
    const { cursor } = await f.leaf.ticketSync.getTicketSyncCursor(COMMAND_ID, f.leafProject.id);
    expect(cursor).toBe(prunedThrough);
    // Later syncs send only what changed.
    expect((await f.sync.sync(LEAF_ID)).sent).toBe(0);
    await f.command.kanban.updateKanbanTask(tickets[0]!.id, { title: "Edited" });
    expect((await f.sync.sync(LEAF_ID)).sent).toBe(1);
    expect((await f.leafTicket(tickets[0]!.id))?.title).toBe("Edited");
  });

  test("a full read starts again when more deletions are forgotten between its pages", async () => {
    const f = await fleet();
    const projectId = f.commandProject.id;
    const [first, second, third] = [
      await create(f, "command", "C1"),
      await create(f, "command", "C2"),
      await create(f, "command", "C3"),
    ];
    const gone = await create(f, "command", "Gone");
    await f.command.kanban.deleteKanbanTask(gone.id);
    const page = (cursor: number, epoch?: string, resyncedThrough?: number) =>
      f.command.ticketSync.ticketSyncChangesSince(
        projectId,
        cursor,
        epoch,
        1,
        undefined,
        resyncedThrough,
      );
    const { epoch } = await page(0);
    pruneTombstones(f.command, projectId);
    const one = await page(0, epoch);
    expect(one).toMatchObject({ reset: true, more: true, items: [{ id: first.id }] });
    const two = await page(one.cursor, epoch, one.prunedThrough);
    expect(two).toMatchObject({ reset: false, more: true, items: [{ id: second.id }] });
    // The leaf already has the first ticket, and its deletion is forgotten.
    await f.command.kanban.deleteKanbanTask(first.id);
    pruneTombstones(f.command, projectId);
    const again = await page(two.cursor, epoch, one.prunedThrough);
    expect(again).toMatchObject({ reset: true, items: [{ id: second.id }] });
    expect(again.liveIds).toEqual([second.id, third.id]);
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
    const inherited = await create(f, "command", "Never edited here");
    await f.sync.sync(LEAF_ID);
    const changes = (cursor: number, epoch?: string) =>
      f.leaf.ticketSync.ticketSyncChangesSince(f.leafProject.id, cursor, epoch);
    const first = await changes(0);
    expect(first.items).toEqual([expect.objectContaining({ id: old.id })]);
    expect(first.items[0]).not.toHaveProperty("ticketNumber");
    await f.leaf.ticketSync.forgetTicketSyncController(COMMAND_ID);
    const { ticketNumber } = (await f.leafTicket(old.id))!;
    expect(ticketNumber).not.toMatch(TEMPORARY);
    // Its leaves get the former copy too: one that follows, and a new one.
    const both = [
      expect.objectContaining({ id: inherited.id, ticketNumber: inherited.ticketNumber! }),
      expect.objectContaining({ id: old.id, ticketNumber }),
    ];
    expect((await changes(first.cursor, first.epoch)).items).toEqual(both);
    expect((await changes(0)).items).toEqual(both);
  });

  test("copies a previous version kept without a place in the change order are sent too", async () => {
    const f = await fleet();
    const inherited = await create(f, "command", "Kept by an older version");
    await f.sync.sync(LEAF_ID);
    await f.leaf.ticketSync.forgetTicketSyncController(COMMAND_ID);
    const rows = readStoredValue<KanbanTask[]>(f.leaf.getDataDir(), "kanban.json")!;
    for (const row of rows) row.sync = { seq: 0, revs: {} };
    seedStore(f.leaf.getDataDir(), "kanban.json", rows);
    const changes = (cursor: number, epoch?: string) =>
      f.leaf.ticketSync.ticketSyncChangesSince(f.leafProject.id, cursor, epoch);
    const sent = await changes(0, syncStore(f.leaf).epoch);
    expect(sent.items).toEqual([
      expect.objectContaining({ id: inherited.id, ticketNumber: inherited.ticketNumber! }),
    ]);
    expect((await changes(sent.cursor, sent.epoch)).items).toEqual([]);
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
    // As a command node, it sends its leaves both.
    const { items } = await f.leaf.ticketSync.ticketSyncChangesSince(
      f.leafProject.id,
      0,
      undefined,
    );
    expect(items).toEqual(
      [ticket, waiting].map(({ id }) =>
        expect.objectContaining({ id, ticketNumber: own.get(id)! }),
      ),
    );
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

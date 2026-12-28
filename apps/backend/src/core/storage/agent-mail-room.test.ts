import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import {
  AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS,
  AGENT_MAIL_MAX_BODY_BYTES,
  AGENT_MAIL_MAX_IDEMPOTENCY_ROWS,
  AGENT_MAIL_MAX_PENDING_INJECTS,
  AGENT_MAIL_MAX_STORE_BYTES,
  AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS,
  agentMailboxId,
  type AgentMailMessage,
} from "@orkestrator/protocol/agent-mail";
import { fixture } from "../agent-mail-storage-test-support.js";
import {
  AGENT_MAIL_QUEUE_ROOM,
  AGENT_MAIL_RECORD_ROOM,
  isAwaitingDelivery,
  makeRoomForBytes,
  makeRoomForRecord,
} from "./agent-mail-room.js";
import type { PersistedAgentMailStore } from "./agent-mail-store.js";
import { StorageService } from "./service.js";
import { readStoredValue, seedStore } from "./test-support.js";

const FROM = { kind: "tab", environmentId: "e1", projectId: "p1", tabId: "agent" } as const;
const HOUR = 60 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const OLD = AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS + HOUR;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function world() {
  const { storage, dataDir } = await fixture();
  const opened = [storage];
  cleanups.push(async () => {
    for (const item of opened) item.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const read = () => readStoredValue<PersistedAgentMailStore>(dataDir, "agent-mail.json")!;
  return {
    storage,
    read,
    edit(change: (store: PersistedAgentMailStore) => void) {
      const store = read();
      change(store);
      seedStore(dataDir, "agent-mail.json", store);
    },
    async restart() {
      const next = new StorageService(dataDir);
      opened.push(next);
      await next.init();
      return next;
    },
    send: (requestId: string, body = "hello", target = storage) =>
      target.sendAgentMail(FROM, { requestId, toEnvironmentId: "e2", toTabId: "agent", body }),
  };
}

/** Adds records nobody needs, `ageMs` old; higher indexes are newer. */
function fillRecords(store: PersistedAgentMailStore, total: number, ageMs: number) {
  const present = Object.keys(store.idempotency).length;
  for (let index = 0; index < total - present; index += 1) {
    store.idempotency[`filler-${present > 1 ? `${present}-` : ""}${index}`] = {
      senderScope: "filler",
      requestId: String(index),
      fingerprint: "fingerprint",
      createdAt: ago(ageMs - index),
    };
  }
}

/** Fills the store to its size limit with copies of `like`, oldest first. */
function fillBytes(
  store: PersistedAgentMailStore,
  like: AgentMailMessage,
  change: (index: number) => Partial<AgentMailMessage>,
) {
  const mailbox = store.mailboxes[agentMailboxId("e3", "agent")]!;
  const count = Math.floor(AGENT_MAIL_MAX_STORE_BYTES / (AGENT_MAIL_MAX_BODY_BYTES + 1_000));
  for (let index = 0; index < count; index += 1) {
    const { autonomousSequence: _sequence, ...base } = like;
    mailbox.messages.push({
      ...base,
      id: `bulk-${index}`,
      toEnvironmentId: "e3",
      body: "x".repeat(AGENT_MAIL_MAX_BODY_BYTES),
      ...change(index),
    });
  }
  // Whatever is left under the limit is less than one more large message.
  const room =
    AGENT_MAIL_MAX_STORE_BYTES - Buffer.byteLength(JSON.stringify(store), "utf8") - 20_000;
  if (room > 0) {
    mailbox.messages.push({
      ...mailbox.messages.at(-1)!,
      id: "bulk-rest",
      body: "x".repeat(room),
    });
  }
}

describe("agent mail at its record limit", () => {
  test("accepts and delivers new mail, removing the oldest records in one batch", async () => {
    const { storage, edit, read, send } = await world();
    edit((store) => fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, OLD));

    const sent = await send("one-more");

    expect((await storage.getAgentMailMessage("e2", "agent", sent.id)).body).toBe("hello");
    const { idempotency } = read();
    expect(Object.keys(idempotency)).toHaveLength(
      AGENT_MAIL_MAX_IDEMPOTENCY_ROWS - AGENT_MAIL_RECORD_ROOM + 1,
    );
    expect(idempotency["filler-0"]).toBeUndefined();
    expect(idempotency[`filler-${AGENT_MAIL_MAX_IDEMPOTENCY_ROWS - 1}`]).toBeDefined();
  });

  test("keeps a waiting message's record, however old, so a retry is not sent twice", async () => {
    const { storage, edit, send } = await world();
    const waiting = await send("waiting", "still to be read");
    edit((store) => {
      for (const record of Object.values(store.idempotency)) record.createdAt = ago(OLD * 5);
      fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, OLD);
    });

    await send("one-more");

    expect((await send("waiting", "still to be read")).id).toBe(waiting.id);
    const inbox = await storage.getAgentMailMailbox("e2", "agent", { limit: 50 });
    expect(inbox.messages.filter(({ id }) => id === waiting.id)).toHaveLength(1);
    expect(inbox.total).toBe(2);
  });

  test("recognises a recent request, even read, after room was made", async () => {
    const { storage, edit, send } = await world();
    const recent = await send("recent");
    await storage.ackAgentMail("e2", "agent", recent.id);
    edit((store) => {
      for (const record of Object.values(store.idempotency)) {
        record.createdAt = ago(AGENT_MAIL_MIN_IDEMPOTENCY_AGE_MS - HOUR);
      }
      fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, OLD);
    });

    await send("one-more");

    expect((await send("recent")).id).toBe(recent.id);
    expect((await storage.getAgentMailMailbox("e2", "agent", { limit: 50 })).total).toBe(2);
  });

  test("grows past the limit when every record is protected, up to the higher one", async () => {
    const { storage, edit, read, send } = await world();
    edit((store) => fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, HOUR));
    await send("grows");
    expect(Object.keys(read().idempotency)).toHaveLength(AGENT_MAIL_MAX_IDEMPOTENCY_ROWS + 1);

    edit((store) => fillRecords(store, AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS, HOUR));
    await expect(send("refused")).rejects.toMatchObject({ code: "store-full" });
    expect(Object.keys(read().idempotency)).toHaveLength(AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS);
    expect((await storage.getAgentMailMailbox("e2", "agent", { limit: 50 })).total).toBe(1);
  });

  test("a store that was already full works after a restart with no user action", async () => {
    const { edit, restart, send } = await world();
    edit((store) => fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, OLD));

    const restarted = await restart();
    const sent = await send("after-update", "hello", restarted);

    expect((await restarted.getAgentMailMessage("e2", "agent", sent.id)).body).toBe("hello");
    expect((await restarted.getAgentMailSummary()).storeFullSince).toBeUndefined();
  });

  test("a record with an unreadable date is kept", () => {
    const store = {
      mailboxes: {},
      idempotency: {},
      counterparts: {},
    } as unknown as PersistedAgentMailStore;
    fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, OLD);
    store.idempotency["filler-0"]!.createdAt = "not a date";
    expect(makeRoomForRecord(store, Date.now()).removed).toBe(AGENT_MAIL_RECORD_ROOM);
    expect(store.idempotency["filler-0"]).toBeDefined();
  });
});

describe("agent mail at its size limit", () => {
  test("removes the oldest settled messages first and accepts the new one", async () => {
    const { storage, edit, read, send } = await world();
    const waiting = await send("waiting", "still to be read");
    edit((store) =>
      fillBytes(store, waiting, (index) => ({
        // The oldest of all is unread, so it is passed over.
        createdAt: ago(OLD * 2 - index * 1_000),
        ...(index === 0 ? {} : { ackedAt: ago(OLD) }),
      })),
    );
    const before = read().mailboxes[agentMailboxId("e3", "agent")]!.messages.map(({ id }) => id);

    const sent = await send("one-more", "y".repeat(AGENT_MAIL_MAX_BODY_BYTES));

    const store = read();
    const after = store.mailboxes[agentMailboxId("e3", "agent")]!.messages.map(({ id }) => id);
    expect(after.length).toBeLessThan(before.length);
    expect(after).toEqual(["bulk-0", ...before.slice(before.length - after.length + 1)]);
    expect(Buffer.byteLength(JSON.stringify(store))).toBeLessThan(AGENT_MAIL_MAX_STORE_BYTES);
    expect((await storage.getAgentMailMailbox("e2", "agent", { limit: 50 })).total).toBe(2);
    expect((await storage.getAgentMailMessage("e2", "agent", sent.id)).bodyBytes).toBe(
      AGENT_MAIL_MAX_BODY_BYTES,
    );
  });

  test("a recent request whose message was removed is still the same request", async () => {
    const { storage, edit, send } = await world();
    const recent = await send("recent", "z".repeat(AGENT_MAIL_MAX_BODY_BYTES));
    await storage.ackAgentMail("e2", "agent", recent.id);
    // The pair's newest message is budget evidence, so send another after it.
    await send("newest");
    edit((store) =>
      fillBytes(store, recent, () => ({ createdAt: new Date().toISOString(), ackedAt: undefined })),
    );

    // Everything else waits, so only this message may go.
    await send("one-more", "y".repeat(25_000));

    const replay = await send("recent", "z".repeat(AGENT_MAIL_MAX_BODY_BYTES));
    expect(replay).toMatchObject({ id: recent.id, body: "" });
    expect((await storage.getAgentMailMailbox("e2", "agent", { limit: 50 })).total).toBe(2);
  });

  test("never removes what the wake budgets are read from", async () => {
    const { read, send } = await world();
    const ids: string[] = [];
    for (const name of ["old", "newest", "unbudgeted"]) ids.push((await send(name)).id);
    const store = read();
    const mailbox = store.mailboxes[agentMailboxId("e2", "agent")]!;
    for (const [index, message] of mailbox.messages.entries()) {
      message.createdAt = ago(OLD);
      message.ackedAt = ago(OLD);
      if (index < 2) message.autonomousSequence = index + 1;
    }

    makeRoomForBytes(store, AGENT_MAIL_MAX_STORE_BYTES * 2, Date.now());

    // The pair's depth and epoch are read from its newest routed message.
    expect(mailbox.messages.map(({ id }) => id)).toEqual([ids[1]!]);
  });

  test("an acknowledgement at the limit makes room instead of failing", async () => {
    const { storage, edit, send } = await world();
    const unread = await send("unread");
    edit((store) =>
      fillBytes(store, unread, (index) => ({
        createdAt: ago(OLD * 2 - index * 1_000),
        ackedAt: ago(OLD),
      })),
    );
    edit((store) => {
      const { messages } = store.mailboxes[agentMailboxId("e3", "agent")]!;
      messages.at(-1)!.body += "x".repeat(
        AGENT_MAIL_MAX_STORE_BYTES - Buffer.byteLength(JSON.stringify(store)) - 10,
      );
    });
    expect((await storage.ackAgentMail("e2", "agent", unread.id)).ackedAt).toBeString();
  });
});

describe("mail from another machine's outbox", () => {
  const LEAF = {
    kind: "node",
    nodeId: "bk_leaf",
    nodeName: "Leaf",
    role: "agent",
    projectId: "p1",
    environmentId: "leaf-env",
    tabId: "agent",
    title: null,
  } as const;
  const item = { requestId: "node:bk_leaf:7", toEnvironmentId: "e2", toTabId: "agent" };
  const deliver = (storage: StorageService, body = "a report") =>
    storage.sendAgentMail(LEAF, { ...item, body }, { outboxItem: { nodeId: LEAF.nodeId, seq: 7 } });

  test("an item the machine may offer again is never accepted as new, however old", async () => {
    const { storage, edit, read, send } = await world();
    const delivered = await deliver(storage);
    await storage.ackAgentMail("e2", "agent", delivered.id);
    const age = (store: PersistedAgentMailStore) => {
      for (const record of Object.values(store.idempotency)) record.createdAt = ago(OLD * 60);
      for (const mailbox of Object.values(store.mailboxes)) {
        for (const message of mailbox.messages) message.createdAt = ago(OLD * 60);
      }
    };
    edit((store) => {
      age(store);
      fillRecords(store, AGENT_MAIL_MAX_IDEMPOTENCY_ROWS, OLD);
    });
    await send("makes-room");
    expect((await deliver(storage)).id).toBe(delivered.id);

    // Retention removes the message, but not the record that answers for it.
    await storage.pruneAgentMail(30);
    await expect(deliver(storage)).rejects.toMatchObject({ code: "already-delivered" });

    // Once the machine is known to have dropped it, the record may go.
    await storage.settleOutboxRecords(LEAF.nodeId, new Set([7]));
    await storage.settleOutboxRecords("bk_other", new Set());
    await storage.pruneAgentMail(30);
    await expect(deliver(storage)).rejects.toMatchObject({ code: "already-delivered" });
    await storage.settleOutboxRecords(LEAF.nodeId, new Set([8]));
    await storage.pruneAgentMail(30);
    expect(
      Object.values(read().idempotency).some(({ requestId }) => requestId === item.requestId),
    ).toBe(false);
  });
});

describe("telling the user agent mail is full", () => {
  test("reports it once, and stops once the largest message fits again", async () => {
    const { storage, edit, send } = await world();
    const announced = spyOn(
      (storage as unknown as { context: { changes: { announceAgentMailSummary(): void } } }).context
        .changes,
      "announceAgentMailSummary",
    );
    edit((store) => fillRecords(store, AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS, HOUR));

    await expect(send("first")).rejects.toMatchObject({ code: "store-full" });
    const since = (await storage.getAgentMailSummary()).storeFullSince;
    expect(since).toBeString();
    await expect(send("second")).rejects.toMatchObject({ code: "store-full" });
    expect((await storage.getAgentMailSummary()).storeFullSince).toBe(since!);
    expect((await storage.getAgentMailInboxSnapshot()).summary.storeFullSince).toBe(since!);
    expect(announced).toHaveBeenCalledTimes(1);

    // Still full a minute later: the check does not end it.
    await storage.pruneAgentMail(30);
    expect((await storage.getAgentMailSummary()).storeFullSince).toBe(since!);

    // A day later the same records may go, with no send to notice it.
    edit((store) => {
      for (const record of Object.values(store.idempotency)) record.createdAt = ago(OLD);
    });
    await storage.pruneAgentMail(30);
    expect((await storage.getAgentMailSummary()).storeFullSince).toBeUndefined();
    expect((await send("first")).id).toBeString();
  });

  test("one record going does not end it, only for the next message to start it again", async () => {
    const { storage, edit, send } = await world();
    const leave = (count: number) =>
      edit((store) => {
        for (const key of Object.keys(store.idempotency).slice(count)) {
          delete store.idempotency[key];
        }
      });
    edit((store) => fillRecords(store, AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS, HOUR));
    await expect(send("first")).rejects.toMatchObject({ code: "store-full" });
    const since = (await storage.getAgentMailSummary()).storeFullSince;

    leave(AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS - 1);
    await storage.pruneAgentMail(30);
    await send("first");
    expect((await storage.getAgentMailSummary()).storeFullSince).toBe(since!);
    await expect(send("second")).rejects.toMatchObject({ code: "store-full" });

    leave(AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS - AGENT_MAIL_RECORD_ROOM);
    await storage.pruneAgentMail(30);
    expect((await storage.getAgentMailSummary()).storeFullSince).toBeUndefined();
  });

  test("a full delivery queue is the same condition, and ends well under its limit", async () => {
    const { storage, edit } = await world();
    const notice = (requestId: string) =>
      storage.sendAgentMail(
        { kind: "system", projectId: "p1", source: "workflow", resourceId: requestId },
        { requestId, toEnvironmentId: "e2", toTabId: "agent", body: "finished" },
      );
    const template = await notice("template");
    expect(template.placement).toBe("pending-inject");
    const mailboxId = agentMailboxId("e3", "agent");
    /** `count` messages wait in all: the one just sent, and the rest in another mailbox. */
    const queue = (count: number) =>
      edit((store) => {
        const messages = Array.from({ length: count - 1 }, (_, index) => ({
          ...template,
          id: `queued-${index}`,
          toEnvironmentId: "e3",
        }));
        store.mailboxes[mailboxId]!.messages = messages;
        store.pendingInject = [
          ...store.pendingInject.filter((entry) => entry.mailboxId !== mailboxId),
          ...messages.map(({ id }) => ({ mailboxId, messageId: id })),
        ];
      });

    queue(AGENT_MAIL_MAX_PENDING_INJECTS);
    await expect(notice("one-more")).rejects.toMatchObject({ code: "store-full" });
    const since = (await storage.getAgentMailSummary()).storeFullSince;
    expect(since).toBeString();

    queue(AGENT_MAIL_MAX_PENDING_INJECTS - 1);
    await storage.pruneAgentMail(30);
    expect((await storage.getAgentMailSummary()).storeFullSince).toBe(since!);

    queue(AGENT_MAIL_MAX_PENDING_INJECTS - AGENT_MAIL_QUEUE_ROOM);
    await storage.pruneAgentMail(30);
    expect((await storage.getAgentMailSummary()).storeFullSince).toBeUndefined();
    expect((await notice("one-more")).placement).toBe("pending-inject");
  });

  test("a message that gets through ends it", async () => {
    const { storage, edit, send } = await world();
    edit((store) => fillRecords(store, AGENT_MAIL_HARD_MAX_IDEMPOTENCY_ROWS, HOUR));
    await expect(send("first")).rejects.toMatchObject({ code: "store-full" });
    edit((store) => {
      store.idempotency = {};
    });
    await send("first");
    expect((await storage.getAgentMailSummary()).storeFullSince).toBeUndefined();
  });
});

describe("mail waiting for delivery", () => {
  const mailbox = (over: object = {}) =>
    ({ ownerKind: "environment", ...over }) as PersistedAgentMailStore["mailboxes"][string];
  const message = (over: object) => ({ placement: "stored", ...over }) as AgentMailMessage;

  test("covers queued, held and unread mail, and a closed main's inheritable mail", () => {
    const closed = mailbox({ tombstonedAt: ago(1) });
    const closedMain = mailbox({
      ownerKind: "coordinator",
      coordinatorRole: "main",
      tombstonedAt: ago(1),
    });
    expect(isAwaitingDelivery(message({ placement: "pending-inject" }), mailbox())).toBe(true);
    expect(isAwaitingDelivery(message({ placement: "inject-held" }), mailbox())).toBe(true);
    expect(isAwaitingDelivery(message({}), mailbox())).toBe(true);
    expect(isAwaitingDelivery(message({}), closed)).toBe(false);
    expect(isAwaitingDelivery(message({ placement: "undeliverable" }), closedMain)).toBe(true);
    expect(isAwaitingDelivery(message({ placement: "undeliverable" }), closed)).toBe(false);
    expect(isAwaitingDelivery(message({ placement: "injected" }), mailbox())).toBe(false);
    expect(isAwaitingDelivery(message({ ackedAt: ago(1) }), mailbox())).toBe(false);
  });
});

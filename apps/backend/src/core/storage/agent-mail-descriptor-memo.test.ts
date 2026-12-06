import { describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { fixture } from "../agent-mail-storage-test-support.js";
import type { PersistedAgentMailStore } from "./agent-mail-store.js";
import { storageInternals } from "./test-support.js";

/**
 * Efficiency 2001 (L-8): the presence pass lists every mailbox every 2 s.
 * The listing is selected once per mail snapshot and filters, and each
 * mailbox's message counts once per frozen mailbox, with the same
 * descriptors as before.
 */
describe("agent mailbox descriptor memoisation", () => {
  test("an unchanged store lists the same descriptors without re-counting", async () => {
    const { storage, dataDir } = await fixture();
    try {
      const sender = { kind: "tab" as const, environmentId: "e1", projectId: "p1", tabId: "agent" };
      const sent = await storage.sendAgentMail(sender, {
        requestId: "request-1",
        toEnvironmentId: "e2",
        toTabId: "agent",
        body: "First",
      });
      await storage.sendAgentMail(sender, {
        requestId: "request-2",
        toEnvironmentId: "e2",
        toTabId: "agent",
        body: "Second",
      });
      const first = await storage.listAgentMailboxes();
      const recipient = () =>
        first.mailboxes.find(
          (mailbox) => mailbox.environmentId === "e2" && mailbox.tabId === "agent",
        );
      expect(recipient()).toMatchObject({ userUnseenCount: 2, agentUnackedCount: 2 });

      // Count reads of each mailbox's messages: an unchanged store reads none.
      const directory = storageInternals(storage).repos.agentMailboxes as unknown as {
        store: { snapshot: () => Promise<PersistedAgentMailStore> };
      };
      const committed = await directory.store.snapshot();
      let messageReads = 0;
      const counted = Object.freeze({
        ...committed,
        mailboxes: Object.freeze(
          Object.fromEntries(
            Object.entries(committed.mailboxes).map(([key, mailbox]) => [
              key,
              Object.freeze({
                ...mailbox,
                messages: new Proxy(mailbox.messages, {
                  get(target, property, receiver) {
                    if (property === Symbol.iterator || property === "length") messageReads += 1;
                    return Reflect.get(target, property, receiver);
                  },
                }),
              }),
            ]),
          ),
        ),
      }) as PersistedAgentMailStore;
      const snapshot = spyOn(directory.store, "snapshot").mockImplementation(async () => counted);
      let again: Awaited<ReturnType<typeof storage.listAgentMailboxes>>;
      try {
        const counting = await storage.listAgentMailboxes();
        expect(counting).toEqual(first);
        expect(messageReads).toBeGreaterThan(0);
        messageReads = 0;
        again = await storage.listAgentMailboxes();
        expect(messageReads).toBe(0);
      } finally {
        snapshot.mockRestore();
      }
      expect(again).toEqual(first);

      await storage.ackAgentMail("e2", "agent", sent.id);
      const acked = await storage.listAgentMailboxes();
      expect(
        acked.mailboxes.find(
          (mailbox) => mailbox.environmentId === "e2" && mailbox.tabId === "agent",
        ),
      ).toMatchObject({ userUnseenCount: 2, agentUnackedCount: 1 });
      // Filters still select: a project filter is its own listing.
      const p2 = await storage.listAgentMailboxes({ projectId: "p2" });
      expect(p2.mailboxes.every((mailbox) => mailbox.projectId === "p2")).toBe(true);
      const all = await storage.listAgentMailboxes();
      expect(all.total).toBe(acked.total);
    } finally {
      storage.close();
      await fs.rm(dataDir, { recursive: true, force: true });
    }
  });
});

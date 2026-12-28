/**
 * What making room costs in a full agent mail store ("Making room" in
 * docs/architecture/agent-messaging.md): the send that makes room, beside an
 * ordinary send to the same store. Synthetic data in the system temporary
 * directory only.
 *
 *   bun apps/backend/scripts/agent-mail-room-bench.ts [--runs 5]
 */
import {
  AGENT_MAIL_MAX_BODY_BYTES,
  AGENT_MAIL_MAX_IDEMPOTENCY_ROWS,
  AGENT_MAIL_MAX_STORE_BYTES,
  type AgentMailMessage,
} from "@orkestrator/protocol/agent-mail";
import type { PersistedAgentMailStore } from "../src/core/storage/agent-mail-store.js";
import { StorageService } from "../src/core/storage/service.js";
import { readStoredValue, seedStore } from "../src/core/storage/test-support.js";
import { benchOption, createAgentMailBenchFixture } from "./agent-mail-bench-fixture.js";

const runs = benchOption("runs", 5);
const fixture = await createAgentMailBenchFixture({
  prefix: "ork-mail-room-bench-",
  environments: 100,
  tabs: 6,
  messages: 600,
});
const { dataDir } = fixture;
const old = (index: number) => new Date(Date.now() - 72 * 3_600_000 + index).toISOString();
const bytes = (store: PersistedAgentMailStore) => Buffer.byteLength(JSON.stringify(store));

function fillRecords(store: PersistedAgentMailStore): void {
  const missing = AGENT_MAIL_MAX_IDEMPOTENCY_ROWS - Object.keys(store.idempotency).length;
  for (let index = 0; index < missing; index += 1) {
    store.idempotency[`filler-${index}`] = {
      senderScope: "tab:environment-with-a-long-id:tab-with-a-long-id",
      requestId: `request-${index}`,
      fingerprint: "f".repeat(64),
      createdAt: old(index),
      mailboxId: "env-1\0tab-1",
      messageId: `gone-${index}`,
    };
  }
}

function fillBytes(store: PersistedAgentMailStore): void {
  const mailboxes = Object.values(store.mailboxes);
  const like = mailboxes.flatMap((mailbox) => mailbox.messages)[0]!;
  const body = "x".repeat(AGENT_MAIL_MAX_BODY_BYTES / 4);
  let size = bytes(store);
  for (let index = 0; ; index += 1) {
    const mailbox = mailboxes[index % mailboxes.length]!;
    const message: AgentMailMessage = {
      ...like,
      id: `bulk-${index}`,
      toEnvironmentId: mailbox.environmentId,
      toTabId: mailbox.tabId,
      createdAt: old(index),
      ackedAt: old(index),
      placement: "injected",
      body,
    };
    delete message.autonomousSequence;
    size += Buffer.byteLength(JSON.stringify(message)) + 1;
    if (size > AGENT_MAIL_MAX_STORE_BYTES - 1_000) return;
    mailbox.messages.push(message);
  }
}

const median = (values: number[]) => values.toSorted((a, b) => a - b)[values.length >> 1]!;
const ms = (values: number[]) =>
  `median ${median(values).toFixed(1)} ms, slowest ${Math.max(...values).toFixed(1)} ms`;

try {
  fixture.storage.close();
  const empty = readStoredValue<PersistedAgentMailStore>(dataDir, "agent-mail.json")!;
  for (const [name, fill] of [
    [`${AGENT_MAIL_MAX_IDEMPOTENCY_ROWS} records`, fillRecords],
    ["32 MiB of messages", fillBytes],
  ] as const) {
    const making: number[] = [];
    const ordinary: number[] = [];
    let shape = "";
    for (let run = 0; run < runs; run += 1) {
      const full = structuredClone(empty);
      fill(full);
      seedStore(dataDir, "agent-mail.json", full);
      const storage = new StorageService(dataDir);
      await storage.init();
      const send = async (requestId: string) => {
        const started = performance.now();
        await storage.sendAgentMail(
          { kind: "user" },
          { requestId, toEnvironmentId: "env-1", toTabId: "tab-1", body: "y".repeat(20_000) },
        );
        return performance.now() - started;
      };
      // Reading the store the first time is part of every start, not of making room.
      await storage.getAgentMailSummary();
      making.push(await send("makes-room"));
      for (let index = 0; index < 5; index += 1) ordinary.push(await send(`ordinary-${index}`));
      storage.close();
      const after = readStoredValue<PersistedAgentMailStore>(dataDir, "agent-mail.json")!;
      if (
        Object.keys(after.idempotency).length >= AGENT_MAIL_MAX_IDEMPOTENCY_ROWS ||
        bytes(after) > AGENT_MAIL_MAX_STORE_BYTES * 0.95
      )
        throw new Error("No room was made");
      shape = `${Object.keys(full.idempotency).length} → ${Object.keys(after.idempotency).length} records, ${(bytes(full) / 2 ** 20).toFixed(1)} → ${(bytes(after) / 2 ** 20).toFixed(1)} MiB`;
    }
    fixture.log(`${name}: ${shape}`);
    fixture.log(`  send that makes room: ${ms(making)}`);
    fixture.log(`  ordinary send after:  ${ms(ordinary)}`);
  }
} finally {
  await fixture.dispose();
}

/**
 * A rider whose state a newer notice reports is retired in the same mailbox
 * write that accepts the newer one (`retireSupersededRiders`), unless its own
 * delivery is in doubt, in which case it is retired once that is known.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { agentMailboxId, type AgentMailStateReport } from "@orkestrator/protocol/agent-mail";
import { fixture } from "../agent-mail-service-test-support.js";
import type { StorageService } from "./service.js";

const mailboxId = agentMailboxId("recipient", "agent");
const FIRST_WATCH = "2030-01-01T10:00:00.000Z";
const SECOND_WATCH = "2030-02-01T10:00:00.000Z";

let storage: StorageService;
let dataDir: string;

beforeEach(async () => {
  ({ storage, dataDir } = await fixture());
});

afterEach(async () => {
  await fs.rm(dataDir, { recursive: true, force: true });
});

function report(sequence: number, overrides: Partial<AgentMailStateReport> = {}) {
  return { key: "watched-pull-request:acme/app#7", since: FIRST_WATCH, sequence, ...overrides };
}

function notice(
  requestId: string,
  stateReport: AgentMailStateReport,
  options: { rideAlong?: boolean } = { rideAlong: true },
) {
  return storage.sendAgentMail(
    { kind: "system", projectId: "project", source: "workflow", resourceId: "acme/app#7" },
    { requestId, toEnvironmentId: "recipient", toTabId: "agent", body: requestId },
    { ...options, stateReport },
  );
}

const read = (id: string) => storage.getAgentMailMessage("recipient", "agent", id);

/** The bodies that would ride along if something woke the recipient now. */
async function waiting(): Promise<string[]> {
  const starter = await storage.sendAgentMail(
    { kind: "user" },
    {
      requestId: crypto.randomUUID(),
      toEnvironmentId: "recipient",
      toTabId: "agent",
      body: "work",
    },
  );
  const listed = await storage.listPendingAgentMailInjects(100, { includeCoalescing: true });
  expect(listed.some((entry) => entry.message.id === starter.id)).toBe(true);
  return listed.filter((entry) => entry.rideAlong).map((entry) => entry.message.body);
}

async function claim(messageId: string, verificationRequestId?: string) {
  const { descriptor } = await storage.getAgentMailMailbox("recipient", "agent");
  const claimed = await storage.beginAgentMailInject(
    mailboxId,
    messageId,
    descriptor.incarnationId,
    verificationRequestId,
    { joinCoalescing: true },
  );
  expect(claimed).not.toBeNull();
}

const SUPERSEDED = { placement: "expired", placementReason: "superseded" };

describe("a newer report of the same state", () => {
  test("retires the waiting one, whether it rides along or wakes", async () => {
    const first = await notice("first", report(1));
    const second = await notice("second", report(2));
    expect(await read(first.id)).toMatchObject(SUPERSEDED);
    expect(await waiting()).toEqual(["second"]);

    const ended = await notice("ended", report(3), {});
    expect(await read(second.id)).toMatchObject(SUPERSEDED);
    expect(ended.placement).toBe("pending-inject");
    expect(await waiting()).toEqual([]);
  });

  test("leaves a different subject and a rider that reports no state alone", async () => {
    await notice("other", report(1, { key: "watched-pull-request:acme/app#8" }));
    await storage.sendAgentMail(
      { kind: "system", projectId: "project", source: "workflow", resourceId: "account" },
      { requestId: "plain", toEnvironmentId: "recipient", toTabId: "agent", body: "plain" },
      { rideAlong: true },
    );
    await notice("ended", report(2), {});
    expect(await waiting()).toEqual(["other", "plain"]);
  });

  test("of a state watched again is not retired by a late notice of the ended watch", async () => {
    const reopened = await notice("reopened", report(1, { since: SECOND_WATCH }));
    await notice("late-end", report(9), {});
    expect(await read(reopened.id)).toMatchObject({ placement: "pending-inject" });
    // An outdated rider that arrives late retires itself.
    expect(await notice("late-rider", report(8))).toMatchObject(SUPERSEDED);
    expect(await waiting()).toEqual(["reopened"]);
  });

  test("replaces a retried notice at the same position whose reading moved on", async () => {
    const first = await notice("before-crash", report(1));
    await notice("after-crash", report(1));
    expect(await read(first.id)).toMatchObject(SUPERSEDED);
    // A replay is the message already placed, not a new report.
    expect((await notice("before-crash", report(1))).id).toBe(first.id);
    expect(await waiting()).toEqual(["after-crash"]);
  });

  test("counts only from the backend, not from an agent's mail", async () => {
    const rider = await notice("rider", report(1));
    const forged = await storage.sendAgentMail(
      { kind: "tab", environmentId: "sender", projectId: "project", tabId: "agent" },
      { requestId: "forged", toEnvironmentId: "recipient", toTabId: "agent", body: "forged" },
      { stateReport: report(9) },
    );
    expect(forged.stateReport).toBeUndefined();
    expect(await read(rider.id)).toMatchObject({ placement: "pending-inject" });
  });
});

describe("a rider whose delivery is in doubt", () => {
  test("is kept while it is confirmed, then retired if it never arrived", async () => {
    const rider = await notice("unconfirmed", report(1));
    await claim(rider.id);
    await storage.finishAgentMailInject(mailboxId, rider.id, {
      outcome: "verify",
      requestId: "dispatch",
    });
    const verifying = await read(rider.id);
    await notice("ended", report(2), {});
    expect(await read(rider.id)).toEqual(verifying);

    // The retry wait has to pass before the journal is asked.
    const realNow = Date.now;
    Date.now = () => realNow() + 60 * 60_000;
    try {
      await claim(rider.id, "dispatch");
      await storage.finishAgentMailInject(mailboxId, rider.id, {
        outcome: "held",
        reason: "parked",
      });
    } finally {
      Date.now = realNow;
    }
    expect(await read(rider.id)).toMatchObject(SUPERSEDED);
    expect(await waiting()).toEqual([]);
  });

  test("is recorded as delivered when the journal says it arrived", async () => {
    const rider = await notice("in-flight", report(1));
    await claim(rider.id);
    await notice("ended", report(2), {});
    expect(await read(rider.id)).toMatchObject({ placementReason: "submitting" });
    await storage.finishAgentMailInject(mailboxId, rider.id, { outcome: "accepted" });
    expect(await read(rider.id)).toMatchObject({ placement: "injected" });
  });

  test.each([
    { outcome: "held", reason: "busy" },
    { outcome: "retry", reason: "rejected" },
  ] as const)("is retired when its dispatch is refused (%j)", async (outcome) => {
    const rider = await notice("refused", report(1));
    await claim(rider.id);
    await notice("ended", report(2), {});
    await storage.finishAgentMailInject(mailboxId, rider.id, outcome);
    expect(await read(rider.id)).toMatchObject(SUPERSEDED);
  });

  test("is still delivered once a person asked for it", async () => {
    const rider = await notice("released", report(1));
    await storage.retryAgentMailInject("recipient", "agent", rider.id);
    await notice("ended", report(2), {});
    expect(await read(rider.id)).toMatchObject({ placement: "pending-inject" });
  });
});

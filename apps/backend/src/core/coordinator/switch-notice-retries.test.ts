/**
 * What becomes of a leaf's account-switch notice that a coordinator on the
 * command node refuses. The leaf's outbox, the collector, the router and the
 * mail store are real; the link is a function call and the refusals are injected.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { AgentMailError, type AgentMailRefusalCode } from "@orkestrator/protocol/agent-mail";
import { ORKESTRATOR_WORKSPACE_ID } from "@orkestrator/protocol/coordinator";
import type { BackendId } from "@orkestrator/protocol/federation";
import { configureLogger, resetLogger } from "@orkestrator/protocol/logger";
import { MailWorld } from "../agent-mail-world-test-support.js";
import { NodeMailCollector } from "../nodes/node-mail-collector.js";
import { emptyNodeMailState, LeafNodeMail, type NodeMailState } from "../nodes/node-mail.js";
import type { PersistedAgentMailStore } from "../storage/agent-mail-store.js";
import { readStoredValue, seedStore } from "../storage/test-support.js";

const COMMAND = "bk_command" as BackendId;
const LEAF = "bk_leaf" as BackendId;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const cleanups: Array<() => void | Promise<void>> = [];
let lines: string[] = [];

beforeEach(() => {
  lines = [];
  configureLogger({ sink: ({ line }) => void lines.push(line) });
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  resetLogger();
});

/** Warnings about mail that was not delivered, from either side of the refusal. */
const warnings = () =>
  lines.filter((line) => /switch-notice\.|mail\.(delivery|notice)-/.test(line));

/** A leaf with notices waiting, and the command node that collects them. */
async function fleet(options: { ackUpToOnly?: boolean } = {}) {
  const command = await MailWorld.create();
  cleanups.push(() => command.close());
  await command.mainTookTurn();
  let state: NodeMailState = emptyNodeMailState();
  const leaf = new LeafNodeMail(
    {
      load: async () => structuredClone(state),
      mutate: async (mutate) => {
        const { next, result } = mutate(structuredClone(state));
        if (next) state = structuredClone(next);
        return result;
      },
    },
    {
      attachedControllers: () => [{ controllerId: COMMAND, displayName: "Command" }],
      mostRecentControllerId: () => COMMAND,
    },
    () => undefined,
  );
  const clock = { now: Date.now() };
  const link = { lostAcks: 0 };
  const start = () => {
    const collector = new NodeMailCollector({
      // Far out of the way: each test says when the outbox is read.
      retryDelayMs: HOUR,
      now: () => clock.now,
      selfId: async () => COMMAND,
      nodeName: async () => "Leaf one",
      link: () => ({
        connected: true,
        invoke: async <T>(name: string, args: Record<string, unknown> = {}) => {
          const notices = args.coordinatorNotices as
            { repositoryHints?: string[]; declined?: number[] } | undefined;
          if (name === "collect_node_outbox")
            return (await leaf.collect(COMMAND, args.after as number, {
              repositoryHints: notices?.repositoryHints ?? [],
            })) as T;
          if (link.lostAcks > 0) {
            link.lostAcks -= 1;
            throw new Error("the answer was lost");
          }
          return (await leaf.ack(
            COMMAND,
            args.upTo as number,
            options.ackUpToOnly ? undefined : (args.sequences as number[]),
            { declined: notices?.declined ?? [] },
          )) as T;
        },
      }),
      deliver: async () => {
        throw new Error("no agent mail in these tests");
      },
      notices: {
        repositoryHints: async () => [],
        deliver: (...notice) =>
          command.coordinator.noticeRouter.fromLeaf.deliverFromLeaf(...notice),
      },
    });
    cleanups.push(() => collector.dispose());
    return collector;
  };
  let collector = start();
  const send = command.storage.sendAgentMail.bind(command.storage);
  const attempts = spyOn(command.storage, "sendAgentMail");
  cleanups.push(() => attempts.mockRestore());
  return {
    command,
    clock,
    link,
    attempts,
    /** Every send is refused with this until it is called with nothing. */
    refuse(error?: Error, only: (requestId: string) => boolean = () => true) {
      attempts.mockImplementation(async (sender, input, sendOptions) => {
        if (error && only(input.requestId)) throw error;
        return send(sender, input, sendOptions);
      });
    },
    queue: (at = new Date().toISOString(), platform: "codex" | "claude" = "codex") =>
      leaf.enqueue(COMMAND, {
        requestId: `account-auto-switch:${platform}:${at}`,
        fromEnvironmentId: "machine",
        fromTabId: "notice",
        body: "An account changed.",
        coordinatorNotice: {
          kind: "auto-switch",
          event: { platform, from: "a@example.com", to: "b@example.com", reason: "limit", at },
        },
      }),
    collect: () => collector.collect(LEAF),
    waiting: () => state.outbox[COMMAND]?.items.map(({ seq }) => seq) ?? [],
    restartCommand() {
      collector.dispose();
      collector = start();
    },
    received: async () => {
      const main = await command.main();
      return (await command.storage.getAgentMailMailbox(main.environmentId, main.tabId)).messages;
    },
  };
}

const refusal = (code: AgentMailRefusalCode) => new AgentMailError(code, "refused");

describe("a notice that can never be delivered", () => {
  test("Orkestrator's own conversation denies every notice: it is not asked", async () => {
    const f = await fleet();
    await f.command.coordinator.ensure(ORKESTRATOR_WORKSPACE_ID);
    await f.command.mainTookTurn(ORKESTRATOR_WORKSPACE_ID);
    await f.queue();
    expect(await f.collect()).toBe(true);
    expect(f.waiting()).toEqual([]);
    expect(await f.received()).toHaveLength(1);
    expect(warnings()).toEqual([]);
  });

  test("delivered, but its message is gone: the lost acknowledgement is made good", async () => {
    const f = await fleet();
    await f.queue();
    f.link.lostAcks = 1;
    await f.collect();
    expect(f.waiting()).toEqual([1]);
    const dataDir = `${f.command.root}/data`;
    const store = readStoredValue<PersistedAgentMailStore>(dataDir, "agent-mail.json")!;
    const old = new Date(Date.now() - 60 * DAY).toISOString();
    for (const { messages } of Object.values(store.mailboxes))
      for (const message of messages) message.createdAt = old;
    seedStore(dataDir, "agent-mail.json", store);
    await f.command.storage.pruneAgentMail(30);
    expect(await f.received()).toHaveLength(0);

    f.restartCommand();
    expect(await f.collect()).toBe(true);
    expect(f.waiting()).toEqual([]);
    expect(await f.received()).toHaveLength(0);
    expect(warnings()).toEqual([]);
  });

  test.each(["policy-denied", "message-not-found", "recipient-not-found"] as const)(
    "%s settles it on both machines, with one warning",
    async (code) => {
      const f = await fleet();
      f.refuse(refusal(code));
      await f.queue();
      for (let pass = 0; pass < 20; pass += 1) await f.collect();
      expect(f.waiting()).toEqual([]);
      expect(f.attempts).toHaveBeenCalledTimes(1);
      expect(warnings()).toHaveLength(1);
      expect(warnings()[0]).toContain(code);
    },
  );

  test("a leaf that still offers a settled notice is answered without asking again", async () => {
    // It acknowledges only up to the first item still waiting, here a store that is full.
    const f = await fleet({ ackUpToOnly: true });
    await f.queue(new Date().toISOString(), "claude");
    await f.queue();
    f.attempts.mockImplementation(async (_sender, input) => {
      throw refusal(input.requestId.includes(":claude:") ? "store-full" : "policy-denied");
    });
    for (let pass = 0; pass < 20; pass += 1) await f.collect();
    expect(f.waiting()).toEqual([1, 2]);
    expect(f.attempts).toHaveBeenCalledTimes(2);
    expect(warnings()).toHaveLength(2);

    f.refuse();
    f.clock.now += HOUR;
    await f.collect();
    expect(f.waiting()).toEqual([]);
    expect(await f.received()).toHaveLength(1);
  });
});

describe("a notice that fails for now", () => {
  test("is retried only with the coordinators that have not refused it for good", async () => {
    const f = await fleet();
    const { storage, coordinator, projectId } = f.command;
    const other = await storage.addProject({
      ...(await storage.getProject(projectId))!,
      id: "other-project",
      gitUrl: "https://example.invalid/other.git",
    });
    await coordinator.ensure(other.id);
    await f.command.mainTookTurn(other.id);
    const refusing = (await f.command.main()).conversationId!;
    let full = true;
    const asked = { refusing: 0, other: 0 };
    const received: string[] = [];
    f.refuse();
    const deliver = f.attempts.getMockImplementation()!;
    f.attempts.mockImplementation(async (sender, input, options) => {
      if (input.requestId.includes(refusing)) {
        asked.refusing += 1;
        throw refusal("policy-denied");
      }
      asked.other += 1;
      if (full) throw refusal("store-full");
      const message = await deliver(sender, input, options);
      received.push(input.requestId);
      return message;
    });
    const refusals = () => warnings().filter((line) => line.includes("switch-notice.failed"));

    await f.queue();
    await f.collect();
    expect(asked).toEqual({ refusing: 1, other: 1 });
    // Logged now: the notice may never be settled by the other one.
    expect(refusals()).toHaveLength(1);
    f.clock.now += 5_000;
    await f.collect();
    expect(asked).toEqual({ refusing: 1, other: 2 });
    expect(f.waiting()).toEqual([1]);

    full = false;
    f.clock.now += 10_000;
    expect(await f.collect()).toBe(true);
    expect(asked).toEqual({ refusing: 1, other: 3 });
    expect(received).toHaveLength(1);
    expect(refusals()).toHaveLength(1);
    expect(f.waiting()).toEqual([]);
  });

  test("is retried less and less often, and still delivered once", async () => {
    const f = await fleet();
    f.refuse(refusal("store-full"));
    await f.queue();
    const attemptedAt: number[] = [];
    const start = f.clock.now;
    // Read far more often than it is retried, as other mail and events make it.
    for (let second = 0; second < 3 * 60; second += 1) {
      const before = f.attempts.mock.calls.length;
      expect(await f.collect()).toBe(false);
      if (f.attempts.mock.calls.length > before) attemptedAt.push((f.clock.now - start) / 1_000);
      f.clock.now += 1_000;
    }
    expect(attemptedAt).toEqual([0, 5, 15, 35, 75, 155]);
    expect(f.waiting()).toEqual([1]);

    f.refuse();
    f.clock.now += HOUR;
    f.link.lostAcks = 1;
    await f.collect();
    await f.collect();
    expect(f.waiting()).toEqual([]);
    expect(await f.received()).toHaveLength(1);
  });

  test("does not hold up a later notice", async () => {
    const f = await fleet();
    f.refuse(refusal("store-full"), (requestId) => requestId.includes(":claude:"));
    await f.queue(new Date().toISOString(), "claude");
    await f.queue();
    await f.collect();
    expect(f.waiting()).toEqual([1]);
    expect(await f.received()).toHaveLength(1);
  });

  test("gives up after a day, having logged a handful of warnings", async () => {
    const f = await fleet();
    f.refuse(refusal("store-full"));
    await f.queue();
    for (let minute = 0; minute <= 25 * 60; minute += 1) {
      await f.collect();
      f.clock.now += MINUTE;
    }
    expect(f.waiting()).toEqual([]);
    expect(f.attempts.mock.calls.length).toBeLessThan(40);
    expect(warnings().length).toBeLessThan(10);
    expect(warnings().at(-1)).toContain("mail.notice-given-up");
  });
});

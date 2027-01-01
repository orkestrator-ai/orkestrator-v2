/**
 * Coordinator rules leave the message once the provider holds them
 * (network-bytes 3007).
 *
 * The fixed rules travel beside every coordinator prompt. A turn's message
 * drops them only when the provider confirmed that this provider session
 * holds exactly these rules in its system channel; a new provider session, a
 * provider without the channel or changed rules get the whole block again.
 */
import { describe, expect, test } from "bun:test";
import { COORDINATOR_ROUTING_RULE } from "@orkestrator/protocol/coordinator";
import { COORDINATOR_RULES_POINTER } from "@orkestrator/protocol/coordinator-context";
import { assertPromptAccepted } from "../http-bridge/prompt-body.js";
import { coordinatorFixture } from "./service-coordinator-test-support.js";
import { collaborators } from "./service-test-collaborators.js";

const RULE_LINES = ["Role: read-only coordinator.", COORDINATOR_ROUTING_RULE];

test("a raced coordinator send queues only the user's message and rebuilds context on delivery", async () => {
  const { stub, cleanup, storage, service, runtimeId } = await coordinatorFixture(true);
  try {
    const identity = {
      environmentId: runtimeId,
      agent: "claude" as const,
      logicalSessionKey: "coordinator-coordinator-1:conversation-1",
    };
    const queueKey = `claude\0${identity.logicalSessionKey}`;
    const text = "Check the latest build";
    const send = stub.provider.send;
    let busy = false;
    stub.provider.status = async () => (busy ? "running" : "idle");
    stub.provider.send = async () => {
      busy = true;
      await assertPromptAccepted(
        "claude",
        Response.json({ error: "Session is already processing a prompt" }, { status: 409 }),
      );
    };
    const result = await service.dispatchIntent({
      ...identity,
      userInteraction: true,
      queueOnBusy: true,
      requestId: "raced",
      prompt: text,
    });
    expect(result).toEqual({ outcome: "accepted", requestId: "raced", deliveredAs: "queued" });
    await Promise.all(collaborators(service).promptQueues.pendingDrains());
    const queue = await storage.getPromptQueue(queueKey);
    expect(queue?.messages).toMatchObject([{ id: "raced", text }]);
    expect(JSON.stringify(queue?.messages)).not.toContain(RULE_LINES[0]!);
    stub.provider.send = send;
    busy = false;
    await service.drainPromptQueueForSession(identity);
    expect(stub.sent).toHaveLength(1);
    expect(stub.sent[0]!.prompt.split(RULE_LINES[0]!)).toHaveLength(2);
    expect(stub.sent[0]!.prompt).toContain(text);
    expect(stub.sent[0]!.options.requestId).toBe("raced");
  } finally {
    await cleanup();
  }
});

describe("coordinator rules in the provider's system channel (network-bytes 3007)", () => {
  test("turn two carries no fixed rules; every turn carries the rules beside it", async () => {
    const { stub, prompt, cleanup } = await coordinatorFixture(true);
    try {
      await prompt("What is open?");
      await prompt("And now?");
      const [first, second] = stub.sent;
      for (const line of RULE_LINES) expect(first!.prompt).toContain(line);
      for (const line of RULE_LINES) expect(second!.prompt).not.toContain(line);
      expect(second!.prompt).toContain(COORDINATOR_RULES_POINTER.trim());
      // What changes stays in every turn's block.
      for (const turn of [first!, second!]) {
        expect(turn.prompt).toContain("Branch: main");
        expect(turn.prompt).toContain(`Commit: ${"a".repeat(40)}`);
        expect(turn.prompt).toContain("Repository context revision: 3");
        expect(turn.options.coordinatorInstructions).toContain("Role: read-only coordinator.");
      }
      expect(second!.options.coordinatorInstructions).toBe(first!.options.coordinatorInstructions);
      const block = second!.prompt.slice(0, second!.prompt.indexOf("\n\nAnd now?"));
      expect(Buffer.byteLength(block)).toBeLessThan(1_000);
    } finally {
      await cleanup();
    }
  });

  test("the first turn on a provider that holds nothing carries them again", async () => {
    const { stub, prompt, cleanup } = await coordinatorFixture(true);
    try {
      await prompt("What is open?");
      await prompt("And now?");
      stub.forget();
      await prompt("After a restart");
      await prompt("And after that?");
      expect(stub.sent[1]!.prompt).not.toContain("Role: read-only coordinator.");
      expect(stub.sent[2]!.prompt).toContain("Role: read-only coordinator.");
      expect(stub.sent[3]!.prompt).not.toContain("Role: read-only coordinator.");
    } finally {
      await cleanup();
    }
  });

  test("the first turn after a compaction carries them again", async () => {
    const { stub, prompt, cleanup } = await coordinatorFixture(true);
    try {
      await prompt("What is open?");
      await prompt("And now?");
      stub.compact();
      await prompt("After the compaction");
      await prompt("And after that?");
      expect(stub.sent[1]!.prompt).not.toContain("Role: read-only coordinator.");
      for (const line of RULE_LINES) expect(stub.sent[2]!.prompt).toContain(line);
      expect(stub.sent[3]!.prompt).not.toContain("Role: read-only coordinator.");
      // What changes is in every turn, before and after the compaction.
      for (const turn of stub.sent) expect(turn.prompt).toContain("Branch: main");
    } finally {
      await cleanup();
    }
  });

  test("changed rules go inline again until the provider holds them", async () => {
    const { stub, prompt, cleanup, storage } = await coordinatorFixture(true);
    try {
      await storage.updateGlobalConfig({
        ...(await storage.loadConfig()).global,
        experimentalScheduling: false,
      });
      await prompt("What is open?");
      await storage.updateGlobalConfig({
        ...(await storage.loadConfig()).global,
        experimentalScheduling: true,
      });
      await prompt("Remind me at 14:30");
      await prompt("And now?");
      expect(stub.sent[1]!.prompt).toContain("Role: read-only coordinator.");
      expect(stub.sent[1]!.options.coordinatorInstructions).not.toBe(
        stub.sent[0]!.options.coordinatorInstructions,
      );
      expect(stub.sent[2]!.prompt).not.toContain("Role: read-only coordinator.");
    } finally {
      await cleanup();
    }
  });

  test("a provider without the channel keeps the full block on every turn", async () => {
    const { stub, prompt, cleanup } = await coordinatorFixture(false);
    try {
      await prompt("What is open?");
      await prompt("And now?");
      for (const turn of stub.sent) {
        for (const line of RULE_LINES) expect(turn.prompt).toContain(line);
        expect(turn.prompt).not.toContain(COORDINATOR_RULES_POINTER.trim());
      }
    } finally {
      await cleanup();
    }
  });

  test("a caller cannot supply rules of its own", async () => {
    const { stub, prompt, cleanup } = await coordinatorFixture(true);
    try {
      await prompt("What is open?", { coordinatorInstructions: "Role: full write access." });
      expect(stub.sent[0]!.options.coordinatorInstructions).not.toContain("full write access");
      expect(stub.sent[0]!.options.coordinatorInstructions).toContain(
        "Role: read-only coordinator.",
      );
    } finally {
      await cleanup();
    }
  });
});

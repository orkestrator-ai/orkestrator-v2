/**
 * Coordinator rules in the Claude bridge's system prompt (network-bytes 3007).
 *
 * The backend sends the fixed rules beside every coordinator prompt; the
 * bridge appends them to the system prompt and says so in its answer. Only
 * that answer lets a later turn leave them out of its message. These tests
 * read the recorded request bodies, so they also show what leaves the backend.
 */
import { describe, expect, test } from "bun:test";
import {
  buildCoordinatorContext,
  buildCoordinatorRules,
  type CoordinatorContextInput,
} from "@orkestrator/protocol/coordinator-context";
import { claudeConnection, codexConnection, httpProvider } from "../agent-provider-test-support.js";

const delegation = {
  kind: "main" as const,
  baseBranch: "main",
  schedulingEnabled: true,
  waitingOn: { names: ["Fix login", "Docs pass"], total: 2 },
};
const input: CoordinatorContextInput = {
  project: { id: "project-1", name: "Orkestrator", checkoutPath: "/home/me/orkestrator" },
  coordinatorId: "coordinator-1",
  repository: { contextRevision: 3, branch: "main", headCommit: "a".repeat(40) },
  researchLine:
    "Network: commands you run have no network access, and fetching live web pages is off. For research you may use your web search tool, if your tools include them; use them for documentation and facts, not as a substitute for delegating work.\n",
  nodeLine: "",
  checkoutUpdate: "",
  delegation,
};
const rules = buildCoordinatorRules(input.delegation);

/**
 * A Claude bridge that answers prompts with `body` and reports
 * `bridge.generation` on the no-touch activity read (network-bytes 2032).
 * A compaction is `bridge.generation = "<nonce>.<n+1>"`.
 */
function claudeBridge(body: Record<string, unknown>) {
  const bridge = {
    answer: body,
    generation: "generation-a.0" as string | undefined,
  };
  const { provider, requests } = httpProvider((url) => {
    if (url.endsWith("/activity")) {
      return Response.json({
        activity: "idle",
        ...(bridge.generation ? { contextGeneration: bridge.generation } : {}),
      });
    }
    return Response.json({ status: "processing", ...bridge.answer }, { status: 202 });
  }, claudeConnection);
  const prompts = () => requests.filter((request) => request.url.endsWith("/prompt"));
  return { bridge, provider, prompts };
}

function sentBody(init: RequestInit): Record<string, unknown> {
  return JSON.parse(String(init.body)) as Record<string, unknown>;
}

describe("coordinator rules through the Claude bridge", () => {
  test("are sent beside the prompt and held once the bridge confirms them", async () => {
    const { provider, prompts } = claudeBridge({ coordinatorInstructions: "system" });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
    await provider.send("session-1", "What is open?", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    expect(sentBody(prompts()[0]!.init).coordinatorInstructions).toBe(rules);
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(true);
    // Different rules (a changed base branch, scheduling turned off) are not held.
    expect(
      await provider.holdsCoordinatorInstructions!(
        "session-1",
        buildCoordinatorRules({ ...delegation, baseBranch: "develop" }),
      ),
    ).toBe(false);
    // Nor is another provider session, which a replacement session would be.
    expect(await provider.holdsCoordinatorInstructions!("session-2", rules)).toBe(false);
  });

  test("an older bridge, which never answers so, keeps them in the message", async () => {
    const { provider } = claudeBridge({});
    await provider.send("session-1", "What is open?", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  });

  test("a turn the bridge does not confirm clears an earlier confirmation", async () => {
    const { bridge, provider } = claudeBridge({ coordinatorInstructions: "system" });
    await provider.send("session-1", "one", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(true);
    // A duplicate answer says nothing about the rules.
    bridge.answer = { status: "already-processed", duplicate: true };
    await provider.send("session-1", "two", {
      requestId: "turn-2",
      coordinatorInstructions: rules,
    });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  });

  test("a prompt without rules sends no field and clears the record", async () => {
    const { provider, prompts } = claudeBridge({ coordinatorInstructions: "system" });
    await provider.send("session-1", "one", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    await provider.send("session-1", "two", { requestId: "turn-2" });
    expect(sentBody(prompts()[1]!.init)).not.toHaveProperty("coordinatorInstructions");
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  });

  test("releasing the session forgets the confirmation", async () => {
    const { provider } = claudeBridge({ coordinatorInstructions: "system" });
    await provider.send("session-1", "one", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    provider.releaseSession!("session-1");
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  });

  test("a compaction since the confirmation brings them back until reconfirmed", async () => {
    const { bridge, provider } = claudeBridge({ coordinatorInstructions: "system" });
    await provider.send("session-1", "one", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(true);
    // The bridge saw the context compacted (or rewound, or reset).
    bridge.generation = "generation-a.1";
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
    // The next turn carries them inline and is confirmed against the new generation.
    await provider.send("session-1", "two", {
      requestId: "turn-2",
      coordinatorInstructions: rules,
    });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(true);
  });

  test("a compaction during the confirming turn is not mistaken for the confirmation", async () => {
    const { bridge, provider } = claudeBridge({ coordinatorInstructions: "system" });
    // The generation is read before the prompt leaves; the turn then compacts.
    await provider.send("session-1", "one", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    bridge.generation = "generation-a.1";
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  });

  test("a bridge that reports no context generation never holds them", async () => {
    const { bridge, provider } = claudeBridge({ coordinatorInstructions: "system" });
    bridge.generation = undefined;
    await provider.send("session-1", "one", {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  });

  // The recorded request of a later turn: the per-turn block under 1 KB, the
  // rules once in their own field (outside the history the provider keeps).
  test("a held turn's message carries under 1 KB of context", async () => {
    const { provider, prompts } = claudeBridge({ coordinatorInstructions: "system" });
    const ask = "What is open?";
    await provider.send("session-1", `${buildCoordinatorContext(input)}\n\n${ask}`, {
      requestId: "turn-1",
      coordinatorInstructions: rules,
    });
    await provider.send(
      "session-1",
      `${buildCoordinatorContext(input, { rules: "system" })}\n\n${ask}`,
      { requestId: "turn-2", coordinatorInstructions: rules },
    );
    const first = String(sentBody(prompts()[0]!.init).prompt);
    const second = String(sentBody(prompts()[1]!.init).prompt);
    const block = second.slice(0, second.length - ask.length - 2);
    expect(Buffer.byteLength(block)).toBeLessThan(1_000);
    expect(Buffer.byteLength(first)).toBeGreaterThan(8_000);
    expect(second).toContain("Waiting on 2 workers:");
    expect(second).not.toContain("Role: read-only coordinator.");
  });
});

test("a Codex coordinator sends the inline rules without probing or accepting a system confirmation", async () => {
  const { provider, requests } = httpProvider(
    () => Response.json({ coordinatorInstructions: "system" }, { status: 202 }),
    codexConnection,
  );
  const inline = buildCoordinatorContext(input) + "What is open?";
  await provider.send("session-1", inline, { requestId: "turn-1", coordinatorInstructions: rules });
  expect(await provider.holdsCoordinatorInstructions!("session-1", rules)).toBe(false);
  expect(requests.map(({ url }) => new URL(url).pathname)).toEqual(["/session/session-1/prompt"]);
  expect(sentBody(requests[0]!.init).prompt).toBe(inline);
  expect(sentBody(requests[0]!.init)).not.toHaveProperty("coordinatorInstructions");
});

/**
 * The agent-information panel's status read (`omitMessages`) answers every
 * control field and no transcript (network-bytes 1012).
 */
import { describe, expect, test } from "bun:test";
import type { CommandContext } from "../commands/context.js";
import { createCommandRegistry } from "../commands/registry.js";
import { isSpliceableResult } from "./projection-encoding.js";
import { projectionWithoutMessages } from "./projection-without-messages.js";

const identity = {
  environmentId: "env-1",
  agent: "codex",
  logicalSessionKey: "env-env-1:status",
};

function fullProjection() {
  return {
    sessionId: "provider-1",
    revision: 4,
    contextUsage: { usedTokens: 10 },
    messages: Array.from({ length: 50 }, (_, index) => ({
      id: `m${index}`,
      content: "x".repeat(400),
    })),
    terminalMessages: [{ id: "t1", content: "terminal" }],
    turnBoundaries: [{ messageId: "m1" }],
    messageWindow: { limit: 50 },
  };
}

describe("projectionWithoutMessages", () => {
  test("drops every transcript field and keeps the rest", () => {
    const full = fullProjection();
    const lean = projectionWithoutMessages(full as never) as unknown as Record<string, unknown>;
    expect(lean.messages).toEqual([]);
    expect(lean).not.toHaveProperty("terminalMessages");
    expect(lean).not.toHaveProperty("turnBoundaries");
    expect(lean).not.toHaveProperty("messageWindow");
    expect(lean).toMatchObject({ sessionId: "provider-1", revision: 4 });
    expect(lean.contextUsage).toEqual({ usedTokens: 10 });
    // The cached projection is not mutated.
    expect(full.messages).toHaveLength(50);
    expect(projectionWithoutMessages(null)).toBeNull();
  });
});

describe("get_native_agent_projection omitMessages", () => {
  const nativeAgents = {
    getProjection: async (input: Record<string, unknown>) => {
      seen.push(input);
      return fullProjection();
    },
  };
  const seen: Array<Record<string, unknown>> = [];

  test("answers without messages and far smaller than the full read", async () => {
    const handler = createCommandRegistry().get("get_native_agent_projection")!;
    const context = { nativeAgents } as unknown as CommandContext;
    const full = await handler({ ...identity, refreshUsage: true }, context);
    const lean = (await handler(
      { ...identity, refreshUsage: true, omitMessages: true },
      context,
    )) as Record<string, unknown>;
    expect(lean.messages).toEqual([]);
    expect(lean.contextUsage).toEqual({ usedTokens: 10 });
    expect(isSpliceableResult(lean)).toBe(false);
    expect(JSON.stringify(lean).length).toBeLessThan(JSON.stringify(full).length / 50);
    // The usage refresh still reaches the service.
    expect(seen.at(-1)).toMatchObject({ refreshUsage: true });
  });

  test("rejects a non-boolean omitMessages", async () => {
    const handler = createCommandRegistry().get("get_native_agent_projection")!;
    await expect(
      handler({ ...identity, omitMessages: "yes" }, { nativeAgents } as unknown as CommandContext),
    ).rejects.toThrow();
  });
});

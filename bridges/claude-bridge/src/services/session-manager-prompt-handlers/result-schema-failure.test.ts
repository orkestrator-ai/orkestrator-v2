import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, describe, expect, test } from "bun:test";
import type { PromptOptions } from "../../types/index.js";
import { ClaudeStructuredOutputError } from "../session-manager-core.js";
import { handleResultMessage } from "./result.js";
import { turnFixture } from "./turn-fixture.js";

// Claude Code 2.1.354 reports `stop_reason: "schema_enforcement_failed"` on a
// result whose subtype can still be `success`. The structured-turn case is in
// `session-manager-prompt.test.ts`; these cover the paths around it.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(promptOptions?: PromptOptions) {
  const { session, turn, dispose } = turnFixture({
    registered: true,
    promptOptions,
    structuredRequestId: promptOptions?.outputSchema ? "schema-request" : undefined,
  });
  cleanups.push(dispose);
  // The turn owns the session, as a live prompt does.
  session.abortController = turn.abortController;
  return { session, turn };
}

function schemaFailure(extra: Record<string, unknown> = {}): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    stop_reason: "schema_enforcement_failed",
    result: "partial answer",
    ...extra,
  } as unknown as SDKMessage;
}

describe("schema_enforcement_failed results", () => {
  test("fail a turn without an output schema with a plain error", async () => {
    const { session, turn } = fixture();
    const settled = handleResultMessage(turn, schemaFailure());
    await expect(settled).rejects.toThrow("Claude could not enforce the requested output schema.");
    await settled.catch((error: unknown) => {
      expect(error).not.toBeInstanceOf(ClaudeStructuredOutputError);
    });
    expect(session.structuredOutput).toBeUndefined();
  });

  test("let the provider's own errors take precedence over the generic text", async () => {
    const { turn } = fixture();
    await expect(
      handleResultMessage(turn, schemaFailure({ errors: ["Field `summary` is required"] })),
    ).rejects.toThrow("Field `summary` is required");
  });

  test("record a structured turn's provider errors as malformed output", async () => {
    const { session, turn } = fixture({ outputSchema: { type: "object" } });
    const settled = handleResultMessage(
      turn,
      schemaFailure({ errors: ["Field `summary` is required"], structured_output: {} }),
    );
    await expect(settled).rejects.toBeInstanceOf(ClaudeStructuredOutputError);
    expect(session.structuredOutput).toMatchObject({
      ok: false,
      requestId: "schema-request",
      error: {
        code: "malformed_output",
        retryable: true,
        message: "Field `summary` is required",
      },
    });
  });
});

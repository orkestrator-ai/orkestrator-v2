import { describe, expect, test } from "bun:test";
import { NATIVE_INLINE_ERROR_MESSAGE_ID_PREFIX } from "@orkestrator/protocol/native-agent";
import { NATIVE_TERMINAL_ERROR_MESSAGE_ID_PREFIX } from "@orkestrator/protocol/native-terminal-rows";
import type { NativeMessage } from "@/lib/chat/native-message-types";
import { stepSignInNeed } from "./pipeline-sign-in";

const AT = "2026-12-06T20:33:00.000Z";
const CLAUDE_REFUSAL =
  "Failed to authenticate: this login reached its time limit and cannot be renewed. Run `claude auth login` to sign in again, or use `claude setup-token` and set `CLAUDE_CODE_OAUTH_TOKEN` for unattended jobs";

function row(
  id: string,
  role: NativeMessage["role"],
  content: string,
  extra: Partial<NativeMessage> = {},
): NativeMessage {
  return { id, role, content, parts: [], createdAt: AT, ...extra } as NativeMessage;
}

const prompt = row("u1", "user", "Build the feature");

describe("stepSignInNeed", () => {
  test("Claude's login refusal reply", () => {
    expect(stepSignInNeed([prompt, row("a1", "assistant", CLAUDE_REFUSAL)], "claude")).toEqual({
      text: CLAUDE_REFUSAL,
      failureAt: AT,
    });
  });

  test("a Codex error status part that names a refused login", () => {
    const reply = row("a1", "assistant", "", {
      parts: [
        {
          type: "status",
          severity: "error",
          content: "Your access token could not be refreshed. Please log out and sign in again.",
        },
      ] as NativeMessage["parts"],
    });
    expect(stepSignInNeed([prompt, reply], "codex")?.text).toContain("sign in again");
  });

  test("a structured authentication reason wins over the text", () => {
    const failure = row(`${NATIVE_TERMINAL_ERROR_MESSAGE_ID_PREFIX}x`, "system", "Turn failed", {
      failure: { reason: "authentication" },
    });
    expect(stepSignInNeed([prompt, failure], "grok")?.text).toBe("Turn failed");
  });

  test("an OpenCode credential row names its model provider", () => {
    const failure = row(
      `${NATIVE_INLINE_ERROR_MESSAGE_ID_PREFIX}1`,
      "assistant",
      "Model request failed (HTTP 401): invalid x-api-key",
      { modelId: "anthropic/claude-sonnet" },
    );
    expect(stepSignInNeed([prompt, failure], "opencode")).toMatchObject({
      openCodeProviderId: "anthropic",
    });
  });

  test("another failure reason is not a sign-in", () => {
    const failure = row(
      `${NATIVE_TERMINAL_ERROR_MESSAGE_ID_PREFIX}x`,
      "system",
      "API Error: 429 Too Many Requests",
    );
    expect(stepSignInNeed([prompt, failure], "codex")).toBeUndefined();
  });

  test("a later prompt or reply retires the refusal", () => {
    const refusal = row("a1", "assistant", CLAUDE_REFUSAL);
    expect(stepSignInNeed([prompt, refusal, row("u2", "user", "Again")], "claude")).toBeUndefined();
    expect(
      stepSignInNeed([prompt, refusal, row("a2", "assistant", "Done.")], "claude"),
    ).toBeUndefined();
  });

  test("a step whose provider error is only in the pipeline's error", () => {
    // The step transcript leaves out Codex's error status line.
    const reply = row("a1", "assistant", "I'll start with the parser.");
    expect(
      stepSignInNeed(
        [prompt, reply],
        "codex",
        "The build session failed: Your access token could not be refreshed. Please log out and sign in again.",
      ),
    ).toEqual({
      text: "Your access token could not be refreshed. Please log out and sign in again.",
    });
    expect(
      stepSignInNeed(
        [prompt],
        "pi",
        "The pi session failed before this prompt was sent: Invalid API key provided",
      ),
    ).toEqual({ text: "Invalid API key provided" });
  });

  test("a failure row for another reason settles it, whatever the pipeline's error", () => {
    const failure = row(
      `${NATIVE_TERMINAL_ERROR_MESSAGE_ID_PREFIX}x`,
      "system",
      "API Error: 429 Too Many Requests",
    );
    expect(
      stepSignInNeed([prompt, failure], "codex", "The build session failed: Not logged in"),
    ).toBeUndefined();
  });

  test("Claude's refusal wording from another provider is only prose", () => {
    expect(
      stepSignInNeed([prompt, row("a1", "assistant", CLAUDE_REFUSAL)], "codex"),
    ).toBeUndefined();
  });

  test("the pipeline's error counts only when it names the provider", () => {
    expect(
      stepSignInNeed(
        [prompt],
        "codex",
        "Codex's ChatGPT login was refused. Sign in to Codex again to keep working.",
      ),
    ).toMatchObject({
      text: expect.stringContaining("Codex"),
    });
    expect(
      stepSignInNeed([prompt], "codex", "git push failed: HTTP 401 Unauthorized"),
    ).toBeUndefined();
    expect(stepSignInNeed([prompt], "codex", "Codex stopped: rate limited")).toBeUndefined();
    expect(
      stepSignInNeed(
        [prompt],
        "claude",
        "The build session failed: Claude ended the turn on an API error.",
      ),
    ).toBeUndefined();
  });
});

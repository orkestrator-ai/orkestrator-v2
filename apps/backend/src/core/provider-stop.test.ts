import { describe, expect, test } from "bun:test";
import type { FailureCause } from "@orkestrator/protocol/failure-reasons";
import {
  describeProviderStop,
  providerStopError,
  sessionFailureCause,
  shortProviderMessage,
} from "./provider-stop.js";

const FIXED = "Claude ended the turn on an API error.";
const say = (input: Partial<Parameters<typeof describeProviderStop>[0]>) =>
  describeProviderStop({ subject: "fix session", agent: "claude", ...input });

describe("describeProviderStop", () => {
  test.each<[FailureCause, string]>([
    ["authentication", "the Claude account is signed out."],
    ["usage-limit", "the Claude account reached its usage limit."],
    ["rate-limit", "Claude is rate limited: the account sent too many requests."],
    ["billing", "the Claude account has a billing problem."],
    ["model-unavailable", "the chosen model is not available to the Claude account."],
    ["context-exhausted", "context limit reached: the conversation no longer fits the model."],
    ["provider-unavailable", "Claude is overloaded or unavailable."],
  ])("names %s from the bridge's reason, and its words say so again", (cause, words) => {
    const { message, stop } = say({ failureReason: cause, error: FIXED });
    expect(message).toBe(`The fix session failed: ${words}`);
    expect(stop).toEqual({ cause, agent: "claude" });
    // The unread mark, the sign-in card and a review panel read the stored text.
    expect(sessionFailureCause(message)).toBe(cause);
  });

  test("names a lost network from the text, and the provider it was for", () => {
    const { message, stop } = say({
      agent: "codex",
      error: "stream disconnected before completion",
    });
    expect(message).toBe(
      "The fix session failed: network error: Codex could not be reached. Its message: stream disconnected before completion.",
    );
    expect(stop.cause).toBe("network-problem");
    expect(sessionFailureCause(message)).toBe("network-problem");
  });

  test("the quoted message cannot change the cause", () => {
    const { message } = say({
      failureReason: "billing",
      error: "Your plan ended. Please run /login with another account",
    });
    expect(sessionFailureCause(message)).toBe("billing");
  });

  test("an unknown error keeps the provider's own short message, scrubbed", () => {
    const secret = `sk-ant-${"a1".repeat(20)}`;
    const { message, stop } = say({
      error: `Claude ended the turn on an API error: Gateway said no to ${secret}\n  (code 12)`,
    });
    expect(message).toBe("The fix session failed: Gateway said no to [redacted] (code 12)");
    expect(stop.cause).toBeUndefined();
  });

  test.each([
    ["single quotes", "password='exampleSecret123' token='exampleToken456'"],
    ["double quotes with spaces", 'password="exampleSecret123 exampleToken456"'],
    ["quoted names", "{'password': 'exampleSecret123', 'token': 'exampleToken456'}"],
  ])("a credential in %s never reaches the stored error", (_name, words) => {
    const { message } = say({ error: `API Error: 418 refused ${words}` });
    expect(message).toStartWith("The fix session failed: API Error: 418 refused");
    expect(message).not.toContain("exampleSecret123");
    expect(message).not.toContain("exampleToken456");
  });

  test("without any words it says that, and a bare failure stays bare", () => {
    expect(say({ error: FIXED }).message).toBe(
      "The fix session failed: the provider gave no reason.",
    );
    expect(say({}).message).toBe("The fix session failed");
  });

  test("a 401 of some other service is not a signed-out account", () => {
    expect(say({ error: "fetch of the docs page: HTTP 401" }).stop.cause).toBeUndefined();
  });

  test("the error carries what the build acts on", () => {
    const error = providerStopError({
      subject: "fix session",
      agent: "codex",
      failureReason: "rate-limit",
      error: "slow down",
      retryAfterMs: 5_000,
    });
    expect(error.stop).toEqual({ cause: "rate-limit", agent: "codex", retryAfterMs: 5_000 });
  });
});

test("a long message is cut after it was scrubbed", () => {
  const message = shortProviderMessage(`${"x ".repeat(190)}Bearer ${"t".repeat(200)} end`)!;
  expect(message.length).toBeLessThanOrEqual(400);
  expect(message).not.toContain("ttt");
  expect(shortProviderMessage("  ")).toBeUndefined();
});

test("an error that is not a session's names no cause", () => {
  expect(sessionFailureCause("git push failed: not signed in")).toBeUndefined();
  expect(
    sessionFailureCause("The fix session failed: claude rejected the prompt (HTTP 503)"),
  ).toBeUndefined();
  expect(sessionFailureCause(undefined)).toBeUndefined();
});

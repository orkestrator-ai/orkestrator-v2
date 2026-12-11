import { describe, expect, test } from "bun:test";
import type { SDKStartupFailureReason } from "@anthropic-ai/claude-agent-sdk";
import { claudeStartupFailureMessage, withStartupFailureDetail } from "./result.js";

// The five reasons Agent SDK 0.3.335 added. Older reasons are covered in
// `session-manager-prompt.test.ts`.
describe("Claude startup failure reasons added in 0.3.335", () => {
  test("initialize_fields_not_delivered points at the wrapper, not a retry", () => {
    const message = claudeStartupFailureMessage("initialize_fields_not_delivered");
    expect(message).toContain("settings or disallowed-tool list");
    expect(message).toContain("wrapper script");
    expect(message).not.toContain("retry");
  });

  test("sideload_flags_disabled names the managed setting and the administrator", () => {
    const message = claudeStartupFailureMessage("sideload_flags_disabled");
    expect(message).toContain("disableSideloadFlags");
    expect(message).toContain("administrator");
    expect(message).not.toContain("retry");
  });

  test("resume_target_not_found says the conversation is missing and offers a new one", () => {
    const message = claudeStartupFailureMessage("resume_target_not_found");
    expect(message).toContain("could not find the conversation to resume");
    expect(message).toContain("start a new conversation");
  });

  test("consumer_terms_review_in_terminal sends the person to a terminal", () => {
    const message = claudeStartupFailureMessage("consumer_terms_review_in_terminal");
    expect(message).toContain("Consumer Terms");
    expect(message).toContain("Run claude in a terminal");
    expect(message).not.toContain("claude.ai");
  });

  test("consumer_terms_accept_on_web keeps the CLI's address after the guidance", () => {
    const guidance = claudeStartupFailureMessage("consumer_terms_accept_on_web");
    expect(guidance).toContain("Consumer Terms on claude.ai");
    expect(guidance).not.toContain("terminal");
    const url = "Accept the updated terms at https://claude.ai/example";
    expect(withStartupFailureDetail(guidance, [url])).toBe(`${guidance}\n\n${url}`);
  });

  test("each new reason has its own message", () => {
    const reasons: SDKStartupFailureReason[] = [
      "initialize_fields_not_delivered",
      "sideload_flags_disabled",
      "resume_target_not_found",
      "consumer_terms_review_in_terminal",
      "consumer_terms_accept_on_web",
    ];
    const messages = reasons.map(claudeStartupFailureMessage);
    expect(new Set(messages).size).toBe(reasons.length);
    expect(messages).not.toContain(claudeStartupFailureMessage("managed_settings_not_delivered"));
  });
});

// Agent SDK 0.3.341 / Claude Code 2.1.341.
describe("Claude startup failure reasons added in 0.3.341", () => {
  test("org_signin_ended asks for a new sign-in, not a retry or a logout", () => {
    const message = claudeStartupFailureMessage("org_signin_ended");
    expect(message).toContain("sign-in has ended");
    expect(message).toContain("Sign in to Claude again");
    expect(message).toContain("your own account");
    expect(message).not.toContain("log out");
    expect(message).not.toBe(claudeStartupFailureMessage("org_config_refused"));
  });
});

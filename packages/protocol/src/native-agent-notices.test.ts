import { describe, expect, test } from "bun:test";
import {
  MODERATION_HELPLINE_TEXT,
  NATIVE_AGENT_NOTICE_CODES,
  codedNoticeText,
  interruptionNoticeText,
  interruptionSourceLabel,
  moderationNoticeText,
  moderationReplacementText,
  moderationTitle,
  noticeCodeTitle,
  parseNativeAgentInterruption,
  parseNativeAgentModeration,
  parseNativeAgentNoticeCode,
} from "./native-agent-notices.js";
// The shapes are re-exported from the module every consumer already imports.
import * as nativeAgent from "./native-agent.js";

describe("interruption", () => {
  test("one sentence per source, and a bare interruption", () => {
    expect(interruptionNoticeText({ source: "user" })).toBe("Interrupted by user");
    expect(interruptionNoticeText({ source: "session" })).toBe("Stopped by the session");
    expect(interruptionNoticeText({ source: "system" })).toBe("Stopped by the system");
    expect(interruptionNoticeText({ source: "provider" })).toBe("Stopped by the provider");
    expect(interruptionNoticeText(undefined)).toBe("Interrupted");
  });

  test("names only the reasons worth naming", () => {
    expect(interruptionNoticeText({ source: "user", reason: "permission_denied" })).toBe(
      "Interrupted by user (permission denied)",
    );
    expect(interruptionNoticeText({ source: "session", reason: "rewind" })).toBe(
      "Stopped by the session (rewind)",
    );
    expect(interruptionNoticeText({ source: "user", reason: "stop", via: "terminal" })).toBe(
      "Interrupted by user",
    );
  });

  test("labels who stopped it", () => {
    expect(interruptionSourceLabel("user")).toBe("You");
    expect(interruptionSourceLabel("provider")).toBe("Provider");
  });

  test("parses a bounded wire value and rejects anything else", () => {
    expect(
      parseNativeAgentInterruption({ source: "user", reason: "stop", via: "terminal" }),
    ).toEqual({ source: "user", reason: "stop", via: "terminal" });
    expect(parseNativeAgentInterruption({ source: "nobody" })).toBeUndefined();
    expect(parseNativeAgentInterruption("user")).toBeUndefined();
    expect(parseNativeAgentInterruption(null)).toBeUndefined();
    // Prose and oversized labels are dropped, never trimmed into a label.
    expect(
      parseNativeAgentInterruption({
        source: "provider",
        reason: "x".repeat(65),
        via: "the user said: rm -rf",
      }),
    ).toEqual({ source: "provider" });
  });

  test("is reachable through native-agent", () => {
    expect(nativeAgent.interruptionNoticeText({ source: "system" })).toBe("Stopped by the system");
  });
});

describe("moderation", () => {
  test("hidden and blocked replies have their own wording", () => {
    expect(moderationTitle({ mode: "hide" })).toBe("This reply was hidden by the provider.");
    expect(moderationNoticeText({ mode: "hide" })).toBe("This reply was hidden by the provider.");
    expect(moderationNoticeText({ mode: "block", reason: "cyber" })).toBe(
      "This reply was blocked by the provider. (cyber)",
    );
  });

  test("a wellbeing replacement adds the helpline text", () => {
    expect(moderationReplacementText("wellbeingPromptHelpline")).toBe(MODERATION_HELPLINE_TEXT);
    expect(moderationReplacementText("somethingElse")).toBeUndefined();
    expect(moderationNoticeText({ mode: "hide", replacement: "wellbeingPromptHelpline" })).toBe(
      `This reply was hidden by the provider. ${MODERATION_HELPLINE_TEXT}`,
    );
  });

  test("parses only known modes and bounded labels", () => {
    expect(
      parseNativeAgentModeration({ mode: "block", reason: "protection:self-harm", text: "x" }),
    ).toEqual({ mode: "block", reason: "protection:self-harm" });
    expect(parseNativeAgentModeration({ mode: "show" })).toBeUndefined();
    expect(parseNativeAgentModeration({ mode: "hide", reason: "a\\nb" })).toEqual({ mode: "hide" });
  });
});

describe("notice codes", () => {
  test("every code has a title", () => {
    for (const code of NATIVE_AGENT_NOTICE_CODES) {
      expect(noticeCodeTitle(code).length).toBeGreaterThan(0);
    }
    expect(noticeCodeTitle("reconnecting")).toBe("Reconnecting to the provider");
    expect(noticeCodeTitle("config-not-applied")).toBe("Configuration not applied");
    expect(noticeCodeTitle("mcp-starting")).toBe("MCP servers starting");
    expect(noticeCodeTitle("extension-diagnostic")).toBe("Extension diagnostic");
  });

  test("drops unknown codes", () => {
    expect(parseNativeAgentNoticeCode("reconnecting")).toBe("reconnecting");
    expect(parseNativeAgentNoticeCode("brand-new")).toBeUndefined();
    expect(parseNativeAgentNoticeCode(3)).toBeUndefined();
  });

  test("titles a coded message without repeating the title", () => {
    expect(codedNoticeText({ message: "github, linear", code: "config-not-applied" })).toBe(
      "Configuration not applied: github, linear",
    );
    expect(codedNoticeText({ message: "Reconnecting to the provider", code: "reconnecting" })).toBe(
      "Reconnecting to the provider",
    );
    expect(codedNoticeText({ message: "", code: "mcp-starting" })).toBe("MCP servers starting");
    expect(codedNoticeText({ message: "Plain", code: "unknown-code" })).toBe("Plain");
    expect(codedNoticeText({ message: "Plain" })).toBe("Plain");
  });
});

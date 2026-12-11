import { afterEach, describe, expect, test } from "bun:test";
import {
  CLAUDE_ALLOW_ACCOUNT_SWITCH_ARG,
  claudeAccountSwitchRefusalMessage,
  claudeCliAcceptsAccountSwitch,
  claudeResumeExtraArgs,
  claudeVersionAcceptsAccountSwitch,
  classifyClaudeAccountSwitchRefusal,
  noteClaudeCliVersion,
  resetObservedClaudeCliVersions,
} from "./claude-account-switch.js";

afterEach(resetObservedClaudeCliVersions);

describe("--allow-account-switch on a resume", () => {
  test("is the documented CLI option, added only when resuming", () => {
    expect(CLAUDE_ALLOW_ACCOUNT_SWITCH_ARG).toBe("allow-account-switch");
    expect(claudeResumeExtraArgs(true, undefined)).toEqual({ "allow-account-switch": null });
    expect(claudeResumeExtraArgs(false, undefined)).toEqual({});
  });

  test("goes to the SDK's own CLI and to a pinned install named by a path", () => {
    expect(claudeCliAcceptsAccountSwitch(undefined)).toBe(true);
    expect(claudeCliAcceptsAccountSwitch("/data/toolchains/claude/2.1.341/claude")).toBe(true);
    expect(claudeCliAcceptsAccountSwitch("C:\\toolchains\\claude\\claude.exe")).toBe(true);
  });

  test("waits for a bare PATH lookup to report its version", () => {
    expect(claudeCliAcceptsAccountSwitch("claude")).toBe(false);
    expect(claudeResumeExtraArgs(true, "claude")).toEqual({});
    noteClaudeCliVersion("2.1.341", "claude");
    expect(claudeResumeExtraArgs(true, "claude")).toEqual({ "allow-account-switch": null });
  });

  test("is left off a CLI that reported an older version, even at a path", () => {
    const path = "/opt/old/claude";
    noteClaudeCliVersion("2.1.335 (Claude Code)", path);
    expect(claudeCliAcceptsAccountSwitch(path)).toBe(false);
    noteClaudeCliVersion("2.1.342", path);
    expect(claudeCliAcceptsAccountSwitch(path)).toBe(true);
    // Nothing parsable is ignored rather than trusted.
    noteClaudeCliVersion("unknown", "claude");
    expect(claudeCliAcceptsAccountSwitch("claude")).toBe(false);
  });

  test("compares versions part by part", () => {
    expect(claudeVersionAcceptsAccountSwitch("2.1.340")).toBe(false);
    expect(claudeVersionAcceptsAccountSwitch("2.1.341")).toBe(true);
    expect(claudeVersionAcceptsAccountSwitch("2.2.0")).toBe(true);
    expect(claudeVersionAcceptsAccountSwitch("1.9.999")).toBe(false);
    expect(claudeVersionAcceptsAccountSwitch(undefined)).toBeUndefined();
  });
});

describe("the CLI's refusal to continue on this account", () => {
  test("recognises the account-ownership refusal by the CLI's wording", () => {
    for (const text of [
      "This session belongs to another account, so nothing was sent.",
      "Nothing was sent: this session can't continue on your current sign-in. To continue it here, sign in again with the account or API key it began with.",
      "Error: This session belongs to someone@example.com's account. To continue on the current sign-in, add --allow-account-switch (same session)",
    ]) {
      expect(classifyClaudeAccountSwitchRefusal(text)).toBe("account-owner");
    }
  });

  test("recognises a limited-retention organization first", () => {
    expect(
      classifyClaudeAccountSwitchRefusal(
        "This session has been in an organization that keeps conversations for a limited time, and on another sign-in its history may be kept longer, so it continues only on a sign-in to that organization.",
      ),
    ).toBe("limited-retention");
  });

  test("leaves ordinary errors and an older CLI's unknown option alone", () => {
    expect(classifyClaudeAccountSwitchRefusal(undefined)).toBeUndefined();
    expect(classifyClaudeAccountSwitchRefusal("Claude Code process exited with code 1")).toBe(
      undefined,
    );
    expect(
      classifyClaudeAccountSwitchRefusal(
        "Claude Code process exited with code 1\nerror: unknown option '--allow-account-switch'",
      ),
    ).toBeUndefined();
  });

  test("each refusal has its own notice, which names no CLI flag", () => {
    const owner = claudeAccountSwitchRefusalMessage("account-owner");
    const retention = claudeAccountSwitchRefusalMessage("limited-retention");
    expect(owner).toContain("began on another Claude account");
    expect(retention).toContain("keeps conversations for a limited time");
    for (const notice of [owner, retention]) {
      expect(notice).not.toContain("--");
      expect(notice).toContain("start a new conversation");
    }
    // The notice itself must not read as the other kind.
    expect(classifyClaudeAccountSwitchRefusal(owner)).toBeUndefined();
  });
});

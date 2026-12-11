import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";

import {
  claudeAccountSwitchRefusalMessage,
  resetObservedClaudeCliVersions,
} from "./claude-account-switch.js";
import {
  createSession,
  getPendingInteractions,
  mockGetMcpServerNames,
  nextQueryCall,
  respondToInteraction,
  sendPrompt,
  track,
  waitFor,
} from "./session-manager-test-harness.js";

/**
 * Automatic account switching resumes a conversation on another account
 * (`claude-account-switch.ts`), and auto mode's unchecked actions go to a
 * person (`askWhenAutoModeCannotCheck`, Agent SDK 0.3.337+).
 */

const AUTO_POLICY: NativeAgentExecutionPolicy = {
  id: "interactive-host",
  sandbox: "none",
  approvals: "auto-approve",
  projectResources: true,
  networkAccess: "full",
};
const DENY_POLICY: NativeAgentExecutionPolicy = { ...AUTO_POLICY, approvals: "deny" };

function context(requestId: string, extra: Record<string, unknown> = {}) {
  return { signal: new AbortController().signal, requestId, ...extra } as never;
}

let savedCliPath: string | undefined;
beforeEach(() => {
  savedCliPath = process.env.CLAUDE_CLI_PATH;
  delete process.env.CLAUDE_CLI_PATH;
});
afterEach(() => {
  if (savedCliPath === undefined) delete process.env.CLAUDE_CLI_PATH;
  else process.env.CLAUDE_CLI_PATH = savedCliPath;
  resetObservedClaudeCliVersions();
});

describe("a resume carries the account-switch permission", () => {
  test("a conversation's first turn does not, every resumed turn does", async () => {
    const fresh = createSession("account-switch-first-turn");
    track(fresh.id);
    const first = sendPrompt(fresh.id, "hello");
    const firstCall = await nextQueryCall();
    expect(firstCall.options.extraArgs).toEqual({ "no-chrome": null });
    expect(firstCall.options.resume).toBeUndefined();
    firstCall.push({ type: "result", subtype: "success" });
    firstCall.finish();
    await first;

    const resumed = createSession("account-switch-resume");
    track(resumed.id);
    resumed.sdkSessionId = "00000000-0000-4000-8000-0000000000aa";
    const next = sendPrompt(resumed.id, "carry on");
    const call = await nextQueryCall();
    expect(call.options.resume).toBe("00000000-0000-4000-8000-0000000000aa");
    expect(call.options.extraArgs).toEqual({ "no-chrome": null, "allow-account-switch": null });
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await next;
  });

  test.each([
    ["2.1.341", { "allow-account-switch": null }],
    ["2.1.340", {}],
    ["unrecognised output", {}],
  ])("gates the first cold PATH resume with the version probe (%s)", async (version, flags) => {
    const bin = await mkdtemp(join(tmpdir(), "claude-resume-bin-"));
    const savedPath = process.env.PATH;
    try {
      await writeFile(
        join(bin, "claude"),
        `#!/bin/sh\n[ "$1" = --version ] || exit 2\nprintf '%s\\n' '${version}'\n`,
        { mode: 0o755 },
      );
      process.env.CLAUDE_CLI_PATH = "claude";
      process.env.PATH = bin;
      const session = createSession("account-switch-path-cli");
      track(session.id);
      session.sdkSessionId = "00000000-0000-4000-8000-0000000000ab";
      const prompt = sendPrompt(session.id, "carry on");
      const call = await nextQueryCall();
      expect(call.options.pathToClaudeCodeExecutable).toBe("claude");
      expect(call.options.extraArgs).toEqual({ "no-chrome": null, ...flags });
      call.push({ type: "result", subtype: "success" });
      call.finish();
      await prompt;
    } finally {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      await rm(bin, { recursive: true, force: true });
    }
  });
});

describe("a refused resume says why", () => {
  test("a refusal result shows the account notice instead of the CLI's text", async () => {
    const session = createSession("account-switch-refused-result");
    track(session.id);
    session.sdkSessionId = "00000000-0000-4000-8000-0000000000ac";
    const prompt = sendPrompt(session.id, "carry on");
    const call = await nextQueryCall();
    call.push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [
        "This session belongs to another account. To continue in a copy on the current sign-in, add --fork-session.",
      ],
    });
    call.finish();
    const notice = claudeAccountSwitchRefusalMessage("account-owner");
    await expect(prompt).rejects.toThrow(notice);
    expect(session.error).toBe(notice);
    expect(session.messages.filter((message) => message.content === notice)).toHaveLength(1);
  });

  test.each([true, false])("preserves an unrelated result failure (resume: %s)", async (resume) => {
    const session = createSession("unrelated-result-failure");
    track(session.id);
    if (resume) session.sdkSessionId = "00000000-0000-4000-8000-0000000000ae";
    const prompt = sendPrompt(session.id, "go");
    const call = await nextQueryCall();
    const failure = resume
      ? "Local command failed while reading --allow-account-switch"
      : "This session belongs to another account";
    call.push({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: [failure],
    });
    call.finish();
    await expect(prompt).rejects.toThrow(failure);
    expect(session.error).toContain(failure);
  });

  test("a refusal that ended the CLI shows the limited-retention notice", async () => {
    const session = createSession("account-switch-refused-exit");
    track(session.id);
    session.sdkSessionId = "00000000-0000-4000-8000-0000000000ad";
    const prompt = sendPrompt(session.id, "carry on");
    const call = await nextQueryCall();
    call.fail(
      new Error(
        "Claude Code process exited with code 1\nThis session has been in an organization that keeps conversations for a limited time, so it continues only on a sign-in to that organization.",
      ),
    );
    const notice = claudeAccountSwitchRefusalMessage("limited-retention");
    await expect(prompt).rejects.toThrow();
    await waitFor(() => session.error === notice);
    expect(session.messages.filter((message) => message.content === notice)).toHaveLength(1);
  });
});

describe("auto mode that cannot check an action", () => {
  test("the query asks for such calls instead of refusing them", async () => {
    const session = createSession("auto-mode-unchecked-option");
    track(session.id);
    const prompt = sendPrompt(session.id, "go", { permissionMode: "auto" });
    const call = await nextQueryCall();
    expect(call.options.permissionMode).toBe("auto");
    expect(call.options.askWhenAutoModeCannotCheck).toBe(true);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });

  test("an unchecked call becomes an approval for this call only", async () => {
    const session = createSession("auto-mode-unchecked-ask");
    track(session.id);
    session.executionPolicy = AUTO_POLICY;
    const prompt = sendPrompt(session.id, "go", { permissionMode: "auto" });
    const call = await nextQueryCall();

    const decisions = [
      call.options.canUseTool!(
        "Bash",
        { command: "rm -rf build" },
        context("unchecked", { autoModeUnchecked: true }),
      ),
      // An ordinary ask in auto mode, as before: a rule may answer it.
      call.options.canUseTool!("Bash", { command: "ls" }, context("plain")),
    ];
    await waitFor(() => getPendingInteractions(session.id).length === 2);
    const pending = new Map(getPendingInteractions(session.id).map((entry) => [entry.id, entry]));
    expect(pending.get("unchecked")).toMatchObject({
      kind: "command-approval",
      humanRequired: true,
    });
    expect(pending.get("unchecked")).not.toHaveProperty("ruleEligible");
    expect((pending.get("unchecked") as { reason?: string }).reason).toContain(
      "Auto mode could not check",
    );
    expect(pending.get("plain")).toMatchObject({ ruleEligible: true });
    expect(pending.get("plain")).not.toHaveProperty("humanRequired");

    respondToInteraction("unchecked", { action: "accept" });
    respondToInteraction("plain", { action: "accept" });
    expect(await decisions[0]).toEqual({
      behavior: "allow",
      updatedInput: { command: "rm -rf build" },
    });
    await Promise.all(decisions);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });

  test.each([
    ["auto-approve", [], "human"],
    ["deny", [], "deny"],
    ["auto-approve", ["mcp__orkestrator__get_workflow_result_status"], "deny"],
  ] as const)(
    "checks workflow tools under %s with deny list %j",
    async (approvals, deny, expected) => {
      const session = createSession("auto-mode-unchecked-workflow");
      track(session.id);
      session.executionPolicy = { ...AUTO_POLICY, approvals, toolPolicy: { deny: [...deny] } };
      const tool = "mcp__orkestrator__get_workflow_result_status";
      mockGetMcpServerNames.mockResolvedValue(new Set(["orkestrator"]));
      const prompt = sendPrompt(session.id, "go", {
        permissionMode: "auto",
      });
      const call = await nextQueryCall();
      if (deny.length === 0) {
        expect((await call.options.canUseTool!(tool, {}, context("ordinary"))).behavior).toBe(
          "allow",
        );
      }

      const decision = call.options.canUseTool!(
        tool,
        {},
        context("unchecked-workflow", { autoModeUnchecked: true }),
      );
      if (expected === "human") {
        await waitFor(() => getPendingInteractions(session.id).length === 1);
        expect(getPendingInteractions(session.id)[0]).toMatchObject({ humanRequired: true });
        respondToInteraction("unchecked-workflow", { action: "accept" });
        expect((await decision).behavior).toBe("allow");
      } else {
        expect((await decision).behavior).toBe("deny");
        expect(getPendingInteractions(session.id)).toEqual([]);
      }
      call.push({ type: "result", subtype: "success" });
      call.finish();
      await prompt;
    },
  );

  test("a denying policy still refuses an unchecked call", async () => {
    const session = createSession("auto-mode-unchecked-deny");
    track(session.id);
    session.executionPolicy = DENY_POLICY;
    const prompt = sendPrompt(session.id, "go", { permissionMode: "auto" });
    const call = await nextQueryCall();
    const decision = await call.options.canUseTool!(
      "Bash",
      { command: "rm -rf build" },
      context("unchecked-deny", { autoModeUnchecked: true }),
    );
    expect(decision.behavior).toBe("deny");
    expect(getPendingInteractions(session.id)).toEqual([]);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });
});

import {
  agentSystemInstructions,
  gitHubRepositoryInstruction,
} from "@orkestrator/protocol/agent-system-instructions";
import { runCommand } from "@orkestrator/protocol/node/command-capture";
import { describe, expect, jest, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_INTERACTION_LIMITS } from "@orkestrator/protocol/agent-interactions";

import {
  abortSession,
  answerQuestion,
  captureEvents,
  createSession,
  deleteSession,
  dismissQuestion,
  getPendingPlanApprovals,
  getPendingInteractions,
  respondToInteraction,
  getPendingQuestions,
  getSession,
  nextQueryCall,
  pendingCalls,
  queryControlOverrides,
  readSdkPrompt,
  readSessionPreferences,
  respondToPlanApproval,
  sendPrompt,
  releaseTemporaryClaudeHome,
  setClaudeHomeForTesting,
  track,
  waitFor,
  blockClaudeConfigDir,
} from "./session-manager-test-harness.js";

// ---------------------------------------------------------------------------
// AskUserQuestion flow via canUseTool
// ---------------------------------------------------------------------------

describe("session system prompt", () => {
  test("tells Claude about background command timeouts, local Markdown docs and image previews", async () => {
    const session = createSession("system-prompt");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "hello");
    const call = await nextQueryCall();
    const systemPrompt = call.options.systemPrompt as { append?: string };
    expect(systemPrompt.append).toContain("MUST read a file before editing");
    expect(systemPrompt.append).toContain("Orkestrator terminal tab");
    expect(systemPrompt.append).toContain("Markdown file in a `docs/` folder");
    expect(systemPrompt.append).toContain("local skills, and the user's own request take priority");
    expect(systemPrompt.append).toContain("save the file inside the working directory");
    expect(systemPrompt.append).toContain("Orkestrator-managed workspace storage");
    expect(systemPrompt.append).toContain("container's /workspace");
    expect(systemPrompt.append).toContain(
      "Project-home checkouts are excluded from host preview reads, even when they are the working directory",
    );
    expect(systemPrompt.append).toContain("cannot be previewed from a local Markdown path");
    expect(systemPrompt.append).toContain("rather than as a Claude Doc or claude.ai artifact");
    expect(systemPrompt.append).toContain("load the `dataviz` skill when it is listed");
    expect(systemPrompt.append?.startsWith(agentSystemInstructions())).toBe(true);
    call.push({ type: "result", subtype: "success", is_error: false, result: "" });
    call.finish();
    await promptPromise.catch(() => undefined);
  });

  test("appends the repository's AGENTS.md only when the CLI does not load the project", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "claude-agents-md-"));
    await writeFile(join(workspace, "AGENTS.md"), "Always show visual changes as images.\n");
    const previousCwd = process.env.CWD;
    process.env.CWD = workspace;
    try {
      const appendFor = async (projectResources: boolean, id: string) => {
        const session = createSession(id);
        track(session.id);
        session.executionPolicy = {
          id: "interactive-host",
          sandbox: "none",
          approvals: "auto-approve",
          projectResources,
          networkAccess: "full",
        };
        const promptPromise = sendPrompt(session.id, "hello");
        const call = await nextQueryCall();
        const append = (call.options.systemPrompt as { append?: string }).append ?? "";
        call.push({ type: "result", subtype: "success", is_error: false, result: "" });
        call.finish();
        await promptPromise.catch(() => undefined);
        return append;
      };
      const withoutProject = await appendFor(false, "agents-md-host");
      expect(withoutProject).toContain("# Repository instructions (AGENTS.md)");
      expect(withoutProject).toContain("Always show visual changes as images.");
      // The `project` source makes the CLI load it itself.
      expect(await appendFor(true, "agents-md-project")).not.toContain("Repository instructions");
    } finally {
      if (previousCwd === undefined) delete process.env.CWD;
      else process.env.CWD = previousCwd;
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("the launched CLI is told the checkout's GitHub repository, except on a read-only turn", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "claude-origin-"));
    const previous = process.env.CWD;
    process.env.CWD = workspace;
    try {
      await runCommand("git", ["init", "--quiet"], { cwd: workspace });
      await runCommand("git", ["remote", "add", "origin", "git@github.com:acme/widget.git"], {
        cwd: workspace,
      });
      const appendFor = async (id: string, options?: Parameters<typeof sendPrompt>[2]) => {
        const session = createSession(id);
        track(session.id);
        const prompt = sendPrompt(session.id, "hello", options);
        const call = await nextQueryCall();
        call.push({ type: "result", subtype: "success", is_error: false, result: "" });
        call.finish();
        await prompt;
        return (call.options.systemPrompt as { append: string }).append;
      };
      const line = gitHubRepositoryInstruction({ owner: "acme", name: "widget" })!;
      expect(await appendFor("origin-writable")).toStartWith(
        `${agentSystemInstructions()}\n\n${line}\n\n`,
      );
      expect(await appendFor("origin-read-only", { readOnly: true })).not.toContain("acme/widget");
    } finally {
      if (previous === undefined) delete process.env.CWD;
      else process.env.CWD = previous;
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("a read-only coordinator excludes project sources and repository instructions", async () => {
    const workspace = await mkdtemp(join(tmpdir(), "claude-review-rules-"));
    const previous = process.env.CWD;
    process.env.CWD = workspace;
    try {
      await writeFile(join(workspace, "AGENTS.md"), "BRANCH CONTROLLED RULES");
      const session = createSession("review-rules");
      track(session.id);
      const prompt = sendPrompt(session.id, "inspect", { readOnly: true });
      const call = await nextQueryCall();
      expect(call.options.settingSources).toEqual([]);
      expect(JSON.stringify(call.options.systemPrompt)).not.toContain("BRANCH CONTROLLED RULES");
      call.push({ type: "result", subtype: "success", is_error: false, result: "" });
      call.finish();
      await prompt;
    } finally {
      if (previous === undefined) delete process.env.CWD;
      else process.env.CWD = previous;
      await rm(workspace, { recursive: true, force: true });
    }
  });

  test("a read-only coordinator's rules go into the system prompt (network-bytes 3007)", async () => {
    const session = createSession("coordinator-rules");
    track(session.id);
    const rules = "Orkestrator coordinator rules. Role: read-only coordinator.";
    const prompt = sendPrompt(session.id, "inspect", {
      readOnly: true,
      coordinatorInstructions: rules,
    });
    const call = await nextQueryCall();
    const append = (call.options.systemPrompt as { append?: string }).append ?? "";
    expect(append).toContain("You are a read-only coordinator.");
    expect(append).toContain(rules);
    expect(append).toContain("must also be in the final message of your turn");
    call.push({ type: "result", subtype: "success", is_error: false, result: "" });
    call.finish();
    await prompt;
  });

  test("a writable session never appends coordinator rules", async () => {
    const session = createSession("not-a-coordinator");
    track(session.id);
    const prompt = sendPrompt(session.id, "hello", {
      coordinatorInstructions: "Orkestrator coordinator rules.",
    });
    const call = await nextQueryCall();
    expect(JSON.stringify(call.options.systemPrompt)).not.toContain(
      "Orkestrator coordinator rules",
    );
    call.push({ type: "result", subtype: "success", is_error: false, result: "" });
    call.finish();
    await prompt;
  });

  test("states the background command ceiling the CLI is launched with", async () => {
    const previous = process.env.BASH_MAX_TIMEOUT_MS;
    process.env.BASH_MAX_TIMEOUT_MS = String(12 * 3_600_000);
    try {
      const session = createSession("system-prompt-background-limit");
      track(session.id);
      const promptPromise = sendPrompt(session.id, "hello");
      const call = await nextQueryCall();
      const systemPrompt = call.options.systemPrompt as { append?: string };
      expect((call.options.env as NodeJS.ProcessEnv).BASH_MAX_TIMEOUT_MS).toBe("43200000");
      expect(systemPrompt.append).toContain("(30 minutes by default, 12 hours at most)");
      call.push({ type: "result", subtype: "success", is_error: false, result: "" });
      call.finish();
      await promptPromise.catch(() => undefined);
    } finally {
      if (previous === undefined) delete process.env.BASH_MAX_TIMEOUT_MS;
      else process.env.BASH_MAX_TIMEOUT_MS = previous;
    }
  });
});

describe("AskUserQuestion flow", () => {
  test("pins AskUserQuestion as parked in canUseTool under bypassPermissions", async () => {
    const session = createSession("question-flow");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "ask me", {
      permissionMode: "bypassPermissions",
    });
    const call = await nextQueryCall();

    expect(typeof call.options.canUseTool).toBe("function");
    expect(call.options.permissionMode).toBe("bypassPermissions");
    expect(call.options.allowDangerouslySkipPermissions).toBe(true);

    const requestedAt = Date.now();
    const canUseToolPromise = call.options.canUseTool!("AskUserQuestion", {
      questions: [
        {
          question: "Pick a color",
          header: "Color choice",
          options: [{ label: "red" }, { label: "blue" }],
        },
      ],
    });

    // The pending question should now be visible to the API surface.
    await waitFor(() => getPendingQuestions(session.id).length === 1);
    const [pending] = getPendingQuestions(session.id);
    expect(pending?.questions[0]?.question).toBe("Pick a color");
    expect(pending?.expiresAt).toBeGreaterThanOrEqual(requestedAt + 5 * 60 * 1000);
    expect(pending?.expiresAt).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000);

    expect(answerQuestion(pending!.id, { "Pick a color": "blue" })).toBe(true);

    const result = (await canUseToolPromise) as {
      behavior: string;
      updatedInput?: { answers?: Record<string, string> };
    };
    expect(result.behavior).toBe("allow");
    expect(result.updatedInput?.answers).toEqual({ "Pick a color": "blue" });

    expect(getPendingQuestions(session.id)).toEqual([]);

    call.finish();
    await promptPromise;
  });

  test("answerQuestion returns false for unknown ids", () => {
    expect(answerQuestion("missing", {})).toBe(false);
  });

  test("logs question settlement metadata without answer content", async () => {
    const session = createSession("question-log-redaction");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "ask privately");
    const call = await nextQueryCall();
    const canUseToolPromise = call.options.canUseTool!("AskUserQuestion", {
      questions: [{ question: "Private question", header: "Private", options: [] }],
    });
    await waitFor(() => getPendingQuestions(session.id).length === 1);
    const [pending] = getPendingQuestions(session.id);
    const privateAnswer = "private-answer-that-must-not-be-logged";
    const logSpy = spyOn(console, "info").mockImplementation(() => undefined);

    try {
      expect(answerQuestion(pending!.id, { "Private question": privateAnswer })).toBe(true);
      await expect(canUseToolPromise).resolves.toMatchObject({ behavior: "allow" });

      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(privateAnswer);
      expect(logSpy.mock.calls).toContainEqual([
        `[bridge.claude] question.answering requestId=${pending!.id} answerCount=1`,
      ]);
      expect(logSpy.mock.calls).toContainEqual([
        `[bridge.claude] question.answers-received questionId=${pending!.id} answerCount=1`,
      ]);
    } finally {
      logSpy.mockRestore();
    }

    call.finish();
    await promptPromise;
  });

  test("denies duplicate question text instead of overwriting one answer", async () => {
    const session = createSession("duplicate-question-text");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "ask twice");
    const call = await nextQueryCall();

    await expect(
      call.options.canUseTool!("AskUserQuestion", {
        questions: [
          { question: "Same question?", header: "First", options: [] },
          { question: "Same question?", header: "Second", options: [] },
        ],
      }),
    ).resolves.toEqual({
      behavior: "deny",
      message:
        "AskUserQuestion contains duplicate question text. Ask the questions again with distinct wording.",
    });
    expect(getPendingQuestions(session.id)).toEqual([]);

    call.finish();
    await promptPromise;
  });

  test("dismissQuestion denies the SDK tool and removes the pending request", async () => {
    const session = createSession("question-dismiss");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "ask");
    const call = await nextQueryCall();
    const toolPromise = call.options.canUseTool!("AskUserQuestion", {
      questions: [{ question: "Continue?" }],
    });
    await waitFor(() => getPendingQuestions(session.id).length === 1);
    const question = getPendingQuestions(session.id)[0];

    expect(dismissQuestion(question.id)).toBe(true);
    expect(await toolPromise).toEqual({
      behavior: "deny",
      message: "User dismissed the question",
    });
    expect(getPendingQuestions(session.id)).toEqual([]);
    expect(dismissQuestion(question.id)).toBe(false);

    call.finish();
    await promptPromise;
  });

  test("abort and query failures release pending questions instead of leaving callbacks suspended", async () => {
    const abortedSession = createSession("question-abort");
    track(abortedSession.id);
    const abortedPrompt = sendPrompt(abortedSession.id, "ask");
    const abortedCall = await nextQueryCall();
    const abortedTool = abortedCall.options.canUseTool!("AskUserQuestion", {
      questions: [{ question: "Abort?" }],
    });
    await waitFor(() => getPendingQuestions(abortedSession.id).length === 1);
    expect(abortSession(abortedSession.id)).toBe(true);
    expect((await abortedTool).behavior).toBe("deny");
    expect(getPendingQuestions(abortedSession.id)).toEqual([]);
    await abortedPrompt;

    const failedSession = createSession("question-failure");
    track(failedSession.id);
    const failedPrompt = sendPrompt(failedSession.id, "ask");
    const failedCall = await nextQueryCall();
    const failedTool = failedCall.options.canUseTool!("AskUserQuestion", {
      questions: [{ question: "Fail?" }],
    });
    await waitFor(() => getPendingQuestions(failedSession.id).length === 1);
    failedCall.fail(new Error("query failed"));
    await expect(failedPrompt).rejects.toThrow("query failed");
    expect((await failedTool).behavior).toBe("deny");
    expect(getPendingQuestions(failedSession.id)).toEqual([]);
  });

  test("pending question and plan approval getters isolate sessions", async () => {
    const first = createSession("first");
    const second = createSession("second");
    track(first.id);
    track(second.id);
    const firstPrompt = sendPrompt(first.id, "first");
    const secondPrompt = sendPrompt(second.id, "second");
    const firstCall = await nextQueryCall();
    const secondCall = await nextQueryCall();
    const firstTool = firstCall.options.canUseTool!("AskUserQuestion", { questions: [] });
    const secondTool = secondCall.options.canUseTool!("AskUserQuestion", { questions: [] });
    await waitFor(() => getPendingQuestions().length === 2);

    expect(getPendingQuestions(first.id)).toHaveLength(1);
    expect(getPendingQuestions(second.id)).toHaveLength(1);

    for (const question of getPendingQuestions()) dismissQuestion(question.id);
    await Promise.all([firstTool, secondTool]);
    firstCall.finish();
    secondCall.finish();
    await Promise.all([firstPrompt, secondPrompt]);
  });

  test("denies and removes an unanswered question after five minutes", async () => {
    const session = createSession("question-timeout");
    track(session.id);
    const { events, stop } = captureEvents();
    const promptPromise = sendPrompt(session.id, "ask");
    const call = await nextQueryCall();

    jest.useFakeTimers();
    try {
      const toolPromise = call.options.canUseTool!("AskUserQuestion", {
        questions: [{ question: "Still there?" }],
      });
      await Promise.resolve();
      expect(getPendingQuestions(session.id)).toHaveLength(1);

      jest.advanceTimersByTime(5 * 60 * 1000);
      await expect(toolPromise).resolves.toEqual({
        behavior: "deny",
        message: "Question timed out after 5 minutes",
      });
      expect(getPendingQuestions(session.id)).toEqual([]);
    } finally {
      jest.useRealTimers();
    }

    call.finish();
    await promptPromise;
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "question.answered",
        sessionId: session.id,
        data: expect.objectContaining({ cancelled: true }),
      }),
    );
    stop();
  });
});

// ---------------------------------------------------------------------------
// ExitPlanMode (plan approval) flow via canUseTool
// ---------------------------------------------------------------------------

describe("plan approval flow", () => {
  test("approving the plan resolves canUseTool with allow and emits plan.exit-requested", async () => {
    const session = createSession("plan-approve");
    track(session.id);

    const { events, stop } = captureEvents();
    try {
      const promptPromise = sendPrompt(session.id, "make a plan", {
        permissionMode: "plan",
        approvalMode: "default",
      });
      const call = await nextQueryCall();

      const requestedAt = Date.now();
      const canUseToolPromise = call.options.canUseTool!("ExitPlanMode", { plan: "do stuff" });

      await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
      const [approval] = getPendingPlanApprovals(session.id);
      expect(approval?.sessionId).toBe(session.id);
      expect(approval?.plan).toBe("do stuff");
      expect(approval?.expiresAt).toBeGreaterThanOrEqual(requestedAt + 5 * 60 * 1000);
      expect(approval?.expiresAt).toBeLessThanOrEqual(Date.now() + 5 * 60 * 1000);

      expect(respondToPlanApproval(approval!.id, true)).toBe(true);

      const result = (await canUseToolPromise) as { behavior: string };
      expect(result.behavior).toBe("allow");
      expect(session.planMode).toBe(false);
      expect(await readSessionPreferences(session.id.slice("session-".length))).toMatchObject({
        planMode: false,
      });

      const exitEvent = events.find(
        (e) => e.type === "plan.exit-requested" && e.sessionId === session.id,
      );
      expect(exitEvent).toBeDefined();

      call.finish();
      await promptPromise;
    } finally {
      stop();
    }
  });

  test("uses each ExitPlanMode payload as the authoritative revised plan", async () => {
    const session = createSession("plan-exit-payload");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "make a plan", {
      permissionMode: "plan",
      approvalMode: "default",
    });
    const call = await nextQueryCall();
    const canUseToolPromise = call.options.canUseTool!("ExitPlanMode", {
      plan: "# Plan\n\n1. Inspect the flow.\n2. Show this plan before approval.",
    });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);
    expect(approval?.plan).toBe(
      "# Plan\n\n1. Inspect the flow.\n2. Show this plan before approval.",
    );

    expect(respondToPlanApproval(approval!.id, false, "Clarify verification")).toBe(true);
    await canUseToolPromise;
    call.finish();
    const repromptCall = await nextQueryCall();
    const revisedToolPromise = repromptCall.options.canUseTool!("ExitPlanMode", {
      plan: "# Plan\n\n1. Inspect the flow.\n2. Show the revised plan before approval.\n3. Run focused tests.",
    });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [revisedApproval] = getPendingPlanApprovals(session.id);
    expect(revisedApproval?.plan).toBe(
      "# Plan\n\n1. Inspect the flow.\n2. Show the revised plan before approval.\n3. Run focused tests.",
    );
    expect(respondToPlanApproval(revisedApproval!.id, true)).toBe(true);
    await expect(revisedToolPromise).resolves.toMatchObject({ behavior: "allow" });
    const command = repromptCall.options.canUseTool!(
      "Bash",
      { command: "touch reviewed" },
      {
        signal: new AbortController().signal,
        requestId: "feedback-bash",
        toolUseID: "feedback-bash",
      },
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    respondToInteraction("feedback-bash", { action: "decline" });
    expect(await command).toMatchObject({ behavior: "deny" });
    repromptCall.push({ type: "result", subtype: "success" });
    repromptCall.finish();
    await promptPromise;
  });

  test("does not register file-edit interception hooks for plan capture", async () => {
    const session = createSession("plan-direct-capture");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "make a plan", { permissionMode: "plan" });
    const call = await nextQueryCall();
    // The only PreToolUse hook is the one that opens a change-measuring window
    // around a call. It observes; it never decides, so a plan-file Write still
    // reaches `canUseTool` untouched.
    const preToolUse =
      (
        call.options.hooks as
          | Record<string, Array<{ hooks: Array<(...args: unknown[]) => Promise<unknown>> }>>
          | undefined
      )?.PreToolUse ?? [];
    for (const matcher of preToolUse) {
      for (const hook of matcher.hooks) {
        await expect(
          hook(
            {
              hook_event_name: "PreToolUse",
              tool_name: "Write",
              tool_input: { file_path: "/tmp/plan.md", content: "# Plan" },
              tool_use_id: "plan-write",
              session_id: "plan-direct-capture",
              cwd: tmpdir(),
            },
            "plan-write",
            { signal: new AbortController().signal },
          ),
        ).resolves.toEqual({});
      }
    }

    const toolPromise = call.options.canUseTool!("ExitPlanMode", {
      plan: "# Plan\n\nVerify behavior.\nVerify behavior.",
    });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);
    expect(approval?.plan).toBe("# Plan\n\nVerify behavior.\nVerify behavior.");
    expect(respondToPlanApproval(approval!.id, true)).toBe(true);
    await expect(toolPromise).resolves.toMatchObject({ behavior: "allow" });
    call.finish();
    await promptPromise;
  });

  test("keeps oversized plans truncated and refuses positive settlement", async () => {
    const session = createSession("plan-truncated");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "make a large plan", {
      permissionMode: "plan",
    });
    const call = await nextQueryCall();
    const toolPromise = call.options.canUseTool!("ExitPlanMode", {
      plan: "x".repeat(AGENT_INTERACTION_LIMITS.maxTextLength + 100),
    });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);
    expect(approval?.plan).toHaveLength(AGENT_INTERACTION_LIMITS.maxTextLength);
    expect(approval?.plan?.startsWith("x")).toBe(true);
    expect(approval?.planTruncated).toBe(true);
    expect(respondToPlanApproval(approval!.id, true)).toBe(false);
    expect(getPendingPlanApprovals(session.id)).toHaveLength(1);
    expect(respondToPlanApproval(approval!.id, false)).toBe(true);
    await expect(toolPromise).resolves.toMatchObject({ behavior: "deny" });
    call.finish();
    const repromptCall = await nextQueryCall();
    repromptCall.push({ type: "result", subtype: "success" });
    repromptCall.finish();
    await promptPromise;
  });

  test("rejecting the plan resolves canUseTool with deny and includes feedback", async () => {
    const session = createSession("plan-reject");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "make a plan", { permissionMode: "plan" });
    const call = await nextQueryCall();
    const originalTurnStartedAt = session.turnStartedAt;
    expect(typeof originalTurnStartedAt).toBe("string");

    const canUseToolPromise = call.options.canUseTool!("ExitPlanMode", { plan: "do stuff" });

    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);

    const privateFeedback = "needs more detail";
    const logSpy = spyOn(console, "info").mockImplementation(() => undefined);
    let result: { behavior: string; message?: string };
    try {
      expect(respondToPlanApproval(approval!.id, false, privateFeedback)).toBe(true);
      result = (await canUseToolPromise) as { behavior: string; message?: string };

      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(privateFeedback);
      expect(logSpy.mock.calls).toContainEqual([
        `[bridge.claude] plan-approval.responding requestId=${approval!.id} approved=false hasFeedback=true`,
      ]);
      expect(logSpy.mock.calls).toContainEqual([
        `[bridge.claude] plan-approval.result approvalId=${approval!.id} approved=false hasFeedback=true`,
      ]);
    } finally {
      logSpy.mockRestore();
    }

    expect(result.behavior).toBe("deny");
    expect(result.message).toContain(privateFeedback);

    // Finish the original turn. session-manager will then re-prompt with the
    // captured rejection feedback - serve a quick success for that re-prompt.
    call.finish();

    const repromptCall = await nextQueryCall();
    expect(session.turnStartedAt).toBe(originalTurnStartedAt);
    repromptCall.push({
      type: "system",
      subtype: "init",
      session_id: "sdk-reprompt",
      mcp_servers: [],
    });
    repromptCall.push({ type: "result", subtype: "success" });
    repromptCall.finish();

    await promptPromise;

    expect(getSession(session.id)?.status).toBe("idle");
    expect(getSession(session.id)?.turnStartedAt).toBeUndefined();
  });

  test("rejecting a plan without feedback denies it and requests a generic revision", async () => {
    const session = createSession("plan-reject-without-feedback");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "make a plan", {
      permissionMode: "plan",
      parameterValues: { ultracode: true, context1m: true, thinking: "budget-8192" },
    });
    const call = await nextQueryCall();
    const toolPromise = call.options.canUseTool!("ExitPlanMode", { plan: "do stuff" });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);

    expect(respondToPlanApproval(approval!.id, false)).toBe(true);
    await expect(toolPromise).resolves.toEqual({
      behavior: "deny",
      message:
        "User rejected the plan. No specific feedback was provided. Please revise your approach based on this feedback.",
    });
    call.finish();

    const repromptCall = await nextQueryCall();
    expect(repromptCall.options.permissionMode).toBe("plan");
    expect(repromptCall.options.settings).toMatchObject({ ultracode: true });
    expect(repromptCall.options.betas).toContain("context-1m-2025-08-07");
    expect(repromptCall.options.thinking).toMatchObject({ budgetTokens: 8192 });
    repromptCall.push({ type: "result", subtype: "success" });
    repromptCall.finish();
    await promptPromise;

    const sdkMessages = (await readSdkPrompt(repromptCall)) as Array<{
      message: { role: string; content: Array<{ type: string; text: string }> };
    }>;
    expect(sdkMessages).toHaveLength(1);
    expect(sdkMessages[0]?.message.role).toBe("user");
    expect(sdkMessages[0]?.message.content[0]?.text).toContain(
      "I don't approve it as-is. Please revise your approach.",
    );
    expect(getPendingPlanApprovals(session.id)).toEqual([]);
  });

  test("surfaces a failed plan-rejection re-prompt instead of reporting success", async () => {
    const session = createSession("reprompt-failure");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "make a plan", { permissionMode: "plan" });
    const firstCall = await nextQueryCall();
    const toolPromise = firstCall.options.canUseTool!("ExitPlanMode", {});
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const approval = getPendingPlanApprovals(session.id)[0];
    expect(respondToPlanApproval(approval.id, false, "change it")).toBe(true);
    expect((await toolPromise).behavior).toBe("deny");
    firstCall.finish();

    const repromptCall = await nextQueryCall();
    repromptCall.fail(new Error("reprompt failed"));

    await expect(promptPromise).rejects.toThrow("reprompt failed");
    expect(session.status).toBe("error");
    expect(session.error).toBe("reprompt failed");
  });

  test("respondToPlanApproval returns false for unknown ids", () => {
    expect(respondToPlanApproval("missing", true)).toBe(false);
  });

  test("forwards permissionMode: 'plan' to the SDK so ExitPlanMode runs in real plan mode", async () => {
    const session = createSession("plan-mode-forwarded");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "make a plan", { permissionMode: "plan" });
    const call = await nextQueryCall();

    expect(call.options.permissionMode).toBe("plan");
    // Plan mode is what runs. The session's policy allows bypass, so the CLI
    // is also permitted to switch into it: a later turn written into this same
    // process (one kept alive by background work) may ask for build mode.
    expect(call.options.allowDangerouslySkipPermissions).toBe(true);

    call.finish();
    await promptPromise;
  });

  test("approval is resolvable even if the UI responds before the SDK awaits the promise", async () => {
    const session = createSession("plan-fast-approve");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "make a plan", { permissionMode: "plan" });
    const call = await nextQueryCall();

    // Kick off canUseTool but respond before awaiting it — this exercises the
    // race where the UI's approve fires synchronously after the request event.
    const canUseToolPromise = call.options.canUseTool!("ExitPlanMode", { plan: "ok" });

    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);
    expect(respondToPlanApproval(approval!.id, true)).toBe(true);

    const result = (await canUseToolPromise) as { behavior: string };
    expect(result.behavior).toBe("allow");

    call.finish();
    await promptPromise;
  });

  // -------------------------------------------------------------------------
  // Defensive fallback: if the SDK fails ExitPlanMode despite an approval
  // (e.g. SDK plan-mode regression), the bridge should rewrite the tool
  // result to success and re-prompt Claude to continue.
  // -------------------------------------------------------------------------
  test("approved ExitPlanMode failure is overridden to success and triggers continuation re-prompt", async () => {
    const session = createSession("plan-approve-but-fail");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "make a plan", {
      permissionMode: "plan",
      approvalMode: "acceptEdits",
      parameterValues: { ultracode: true, context1m: true, thinking: "budget-8192" },
    });
    const call = await nextQueryCall();

    call.push({
      type: "system",
      subtype: "init",
      session_id: "sdk-approved-fail",
      mcp_servers: [],
    });

    // User approves the plan via canUseTool
    const canUseToolPromise = call.options.canUseTool!("ExitPlanMode", { plan: "ship it" });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);
    expect(respondToPlanApproval(approval!.id, true)).toBe(true);
    const canUseToolResult = (await canUseToolPromise) as { behavior: string };
    expect(canUseToolResult.behavior).toBe("allow");

    // Simulate the SDK emitting an assistant message containing the
    // ExitPlanMode tool_use, then a user message with a FAILED tool_result.
    call.push({
      type: "assistant",
      uuid: "asst-1",
      message: {
        content: [
          {
            type: "tool_use",
            id: "tool-exit-1",
            name: "ExitPlanMode",
            input: { plan: "ship it" },
          },
        ],
      },
    });
    call.push({
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "tool-exit-1",
            content: "Error: not in plan mode",
            is_error: true,
          },
        ],
      },
    });
    call.push({ type: "result", subtype: "success" });
    call.finish();

    // Bridge should have queued a continuation re-prompt — serve it.
    const repromptCall = await nextQueryCall();
    // The re-prompt should NOT be in plan mode (user has approved; Claude needs full tools)
    expect(repromptCall.options.permissionMode).toBe("acceptEdits");
    const command = repromptCall.options.canUseTool!(
      "Bash",
      { command: "touch reviewed" },
      {
        signal: new AbortController().signal,
        requestId: "continuation-bash",
        toolUseID: "continuation-bash",
      },
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    respondToInteraction("continuation-bash", { action: "decline" });
    expect(await command).toMatchObject({ behavior: "deny" });
    expect(repromptCall.options.settings).toMatchObject({ ultracode: true });
    expect(repromptCall.options.betas).toContain("context-1m-2025-08-07");
    expect(repromptCall.options.thinking).toMatchObject({ budgetTokens: 8192 });
    repromptCall.push({
      type: "system",
      subtype: "init",
      session_id: "sdk-approved-fail",
      mcp_servers: [],
    });
    repromptCall.push({ type: "result", subtype: "success" });
    repromptCall.finish();

    await promptPromise;

    // Recursion guard: after the original sendPrompt resolves, there should be
    // no further queued query calls. The `_isReprompt` flag on the recursive
    // sendPrompt prevents the fallback from re-triggering on the re-prompt
    // itself.
    expect(pendingCalls.length).toBe(0);

    // The original assistant message's ExitPlanMode tool should now show success,
    // not the SDK's reported failure.
    const messages = getSession(session.id)?.messages ?? [];
    const assistantWithTool = messages.find(
      (m) => m.role === "assistant" && m.parts.some((p) => p.toolName === "ExitPlanMode"),
    );
    expect(assistantWithTool).toBeDefined();
    const exitPart = assistantWithTool?.parts.find((p) => p.toolName === "ExitPlanMode");
    expect(exitPart?.toolState).toBe("success");
    expect(exitPart?.toolError).toBeUndefined();
  });

  test("deleteSession releases a pending plan approval", async () => {
    const session = createSession("delete-plan");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "plan", { permissionMode: "plan" });
    const call = await nextQueryCall();
    const toolPromise = call.options.canUseTool!("ExitPlanMode", {});
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);

    expect(deleteSession(session.id)).toBe(true);
    expect((await toolPromise).behavior).toBe("deny");
    expect(getPendingPlanApprovals(session.id)).toEqual([]);
    await promptPromise;
  });

  test("abort and query failures release pending plan approvals", async () => {
    const abortedSession = createSession("plan-abort");
    track(abortedSession.id);
    const abortedPrompt = sendPrompt(abortedSession.id, "plan", { permissionMode: "plan" });
    const abortedCall = await nextQueryCall();
    const abortedTool = abortedCall.options.canUseTool!("ExitPlanMode", {});
    await waitFor(() => getPendingPlanApprovals(abortedSession.id).length === 1);

    expect(abortSession(abortedSession.id)).toBe(true);
    await expect(abortedTool).resolves.toEqual({
      behavior: "deny",
      message: "Session terminated",
    });
    expect(getPendingPlanApprovals(abortedSession.id)).toEqual([]);
    await abortedPrompt;

    const failedSession = createSession("plan-query-failure");
    track(failedSession.id);
    const failedPrompt = sendPrompt(failedSession.id, "plan", { permissionMode: "plan" });
    const failedCall = await nextQueryCall();
    const failedTool = failedCall.options.canUseTool!("ExitPlanMode", {});
    await waitFor(() => getPendingPlanApprovals(failedSession.id).length === 1);

    failedCall.fail(new Error("query failed"));
    await expect(failedPrompt).rejects.toThrow("query failed");
    // The process ending withdraws the card before the turn's own cleanup.
    await expect(failedTool).resolves.toEqual({
      behavior: "deny",
      message: "The plan approval was withdrawn",
    });
    expect(getPendingPlanApprovals(failedSession.id)).toEqual([]);
  });

  test("only the current request's restriction keeps a Build turn out of Plan mode", async () => {
    // `restored`: no execution policy, as a replacement bridge rebuilds a
    // session from disk. `adopted`: a pipeline conversation reopened as an
    // interactive tab, whose ordinary Build message omits the restriction.
    const cases = [
      { name: "restored", policy: undefined, prevent: true, plan: false, denied: true },
      { name: "adopted", policy: "pipeline", prevent: false, plan: false, denied: false },
      { name: "pipeline", policy: "pipeline", prevent: true, plan: false, denied: true },
      { name: "explicit-plan", policy: "pipeline", prevent: true, plan: true, denied: false },
      { name: "dont-ask", policy: undefined, prevent: true, plan: false, denied: true },
    ] as const;
    for (const { name, policy, prevent, plan, denied } of cases) {
      const session = createSession(`plan-guard-${name}`);
      track(session.id);
      if (policy) {
        session.executionPolicy = {
          id: policy,
          sandbox: "none",
          approvals: "auto-approve",
          projectResources: false,
          networkAccess: "full",
        };
      }
      const prompt = sendPrompt(session.id, "work", {
        readOnly: false,
        permissionMode: plan ? "plan" : name === "dont-ask" ? "dontAsk" : "bypassPermissions",
        ...(name === "dont-ask" ? { approvalMode: "dontAsk" as const } : {}),
        ...(prevent ? { preventPlanMode: true } : {}),
      });
      const call = await nextQueryCall();
      if (denied) {
        for (const tool of ["EnterPlanMode", "ExitPlanMode"]) {
          expect(await call.options.canUseTool!(tool, {})).toMatchObject({ behavior: "deny" });
        }
        expect(session.planMode).not.toBe(true);
        expect(getPendingPlanApprovals(session.id)).toHaveLength(0);
      } else if (plan) {
        const exit = call.options.canUseTool!("ExitPlanMode", { plan: "proposal" });
        await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
        respondToPlanApproval(getPendingPlanApprovals(session.id)[0]!.id, true);
        expect(await exit).toMatchObject({ behavior: "allow" });
      } else {
        expect(await call.options.canUseTool!("EnterPlanMode", {})).toMatchObject({
          behavior: "allow",
        });
        expect(session.planMode).toBe(true);
      }
      call.finish();
      await prompt;
    }
  });

  test("an automated Build sent to a tab left in Plan mode takes it out of Plan", async () => {
    // `dontAsk` alone says nothing about the toggle; the restriction does.
    for (const approvalMode of ["bypassPermissions", "dontAsk"] as const) {
      const session = createSession(`plan-guard-plan-session-${approvalMode}`);
      track(session.id);
      session.planMode = true;
      const prompt = sendPrompt(session.id, "Resolve", {
        readOnly: false,
        permissionMode: approvalMode,
        ...(approvalMode === "dontAsk" ? { approvalMode } : {}),
        preventPlanMode: true,
      });
      const call = await nextQueryCall();
      expect(session.planMode).toBe(false);
      for (const tool of ["EnterPlanMode", "ExitPlanMode"]) {
        expect(await call.options.canUseTool!(tool, {})).toMatchObject({ behavior: "deny" });
      }
      expect(getPendingPlanApprovals(session.id)).toHaveLength(0);
      call.finish();
      await prompt;
    }
  });

  test("an ordinary dontAsk prompt leaves the tab's Plan toggle alone", async () => {
    const session = createSession("plan-guard-dont-ask-ordinary");
    track(session.id);
    session.planMode = true;
    const prompt = sendPrompt(session.id, "work", {
      permissionMode: "dontAsk",
      approvalMode: "dontAsk",
    });
    const call = await nextQueryCall();
    expect(session.planMode).toBe(true);
    call.finish();
    await prompt;
  });

  test("EnterPlanMode emits its event and unrelated tools pass their input through", async () => {
    const session = createSession("tool-routing");
    track(session.id);
    const { events, stop } = captureEvents();
    try {
      const promptPromise = sendPrompt(session.id, "tools");
      const call = await nextQueryCall();
      expect(await call.options.canUseTool!("EnterPlanMode", { reason: "plan" })).toEqual({
        behavior: "allow",
        updatedInput: { reason: "plan" },
      });
      expect(await call.options.canUseTool!("Read", { file_path: "a.ts" })).toEqual({
        behavior: "allow",
        updatedInput: { file_path: "a.ts" },
      });
      expect(session.planMode).toBe(true);
      expect(await readSessionPreferences(session.id.slice("session-".length))).toMatchObject({
        planMode: true,
      });
      call.finish();
      await promptPromise;
      expect(events.some((event) => event.type === "plan.enter-requested")).toBe(true);
    } finally {
      stop();
    }
  });

  test("denies EnterPlanMode when its durable preference cannot be written", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-enter-plan-failure-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("enter-plan-failure");
      track(session.id);
      const { events, stop } = captureEvents();
      try {
        const promptPromise = sendPrompt(session.id, "tools", {
          permissionMode: "default",
        });
        const call = await nextQueryCall();
        await blockClaudeConfigDir(directory);

        const result = await call.options.canUseTool!("EnterPlanMode", { reason: "plan" });
        expect(result.behavior).toBe("deny");
        expect(result.message).toContain("could not be persisted safely");
        expect(session.planMode).toBeUndefined();
        expect(events.some((event) => event.type === "plan.enter-requested")).toBe(false);

        call.finish();
        await promptPromise;
      } finally {
        stop();
      }
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("keeps plan mode enabled when an approved exit cannot be persisted", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-exit-plan-failure-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("exit-plan-failure");
      track(session.id);
      session.planMode = true;
      const { events, stop } = captureEvents();
      try {
        const promptPromise = sendPrompt(session.id, "tools", {
          permissionMode: "default",
        });
        const call = await nextQueryCall();
        const toolPromise = call.options.canUseTool!("ExitPlanMode", {
          plan: "Persist the completed plan-mode exit",
        });
        await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
        await blockClaudeConfigDir(directory);
        const approval = getPendingPlanApprovals(session.id)[0];
        expect(respondToPlanApproval(approval.id, true)).toBe(true);

        const result = await toolPromise;
        expect(result.behavior).toBe("deny");
        expect(result.message).toContain("could not be exited safely");
        expect(session.planMode).toBe(true);
        expect(events.some((event) => event.type === "plan.exit-requested")).toBe(false);

        call.finish();
        await promptPromise;
      } finally {
        stop();
      }
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("keeps plan mode enabled when the CLI says plan mode is still in effect", async () => {
    // Agent SDK 0.3.335 answers set_permission_mode with the effective mode.
    const asked: string[] = [];
    queryControlOverrides.setPermissionMode = async (mode: string) => {
      asked.push(mode);
      return { mode: "plan" };
    };
    const session = createSession("exit-plan-refused");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "make a plan", {
      permissionMode: "plan",
      approvalMode: "default",
    });
    const call = await nextQueryCall();
    const toolPromise = call.options.canUseTool!("ExitPlanMode", { plan: "do stuff" });
    await waitFor(() => getPendingPlanApprovals(session.id).length === 1);
    const [approval] = getPendingPlanApprovals(session.id);
    expect(respondToPlanApproval(approval!.id, true)).toBe(true);

    const result = (await toolPromise) as { behavior: string; message?: string };
    expect(result.behavior).toBe("deny");
    expect(result.message).toContain("Claude stayed in plan mode");
    expect(session.planMode).toBe(true);
    expect(asked).toEqual(["default", "plan"]);

    call.finish();
    await promptPromise;
  });

  test("denies and removes an unanswered plan approval after five minutes", async () => {
    const session = createSession("plan-timeout");
    track(session.id);
    const { events, stop } = captureEvents();
    const promptPromise = sendPrompt(session.id, "plan", { permissionMode: "plan" });
    const call = await nextQueryCall();

    jest.useFakeTimers();
    try {
      const toolPromise = call.options.canUseTool!("ExitPlanMode", {});
      await Promise.resolve();
      expect(getPendingPlanApprovals(session.id)).toHaveLength(1);

      jest.advanceTimersByTime(5 * 60 * 1000);
      await expect(toolPromise).resolves.toEqual({
        behavior: "deny",
        message: "Plan approval timed out after 5 minutes",
      });
      expect(getPendingPlanApprovals(session.id)).toEqual([]);
    } finally {
      jest.useRealTimers();
    }

    call.finish();
    await promptPromise;
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "plan.approval-responded",
        sessionId: session.id,
        data: expect.objectContaining({ cancelled: true }),
      }),
    );
    stop();
  });
});

describe("permission suggestions", () => {
  test("does not persist SDK suggestions for an allow-once decision", async () => {
    const session = createSession("permission-suggestions");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash" }] }];
    expect(
      await call.options.canUseTool!("Bash", { command: "ls" }, {
        signal: new AbortController().signal,
        suggestions,
      } as never),
    ).toEqual({
      behavior: "allow",
      updatedInput: { command: "ls" },
    });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("allows without a permission update when the SDK offered none", async () => {
    const session = createSession("permission-no-suggestions");
    track(session.id);

    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    expect(
      await call.options.canUseTool!("Bash", { command: "ls" }, {
        signal: new AbortController().signal,
      } as never),
    ).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });
});

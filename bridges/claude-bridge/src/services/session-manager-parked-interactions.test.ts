import { describe, expect, jest, test } from "bun:test";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { COORDINATOR_WORKER_OFFER } from "@orkestrator/protocol/coordinator";
import { permissionRuleOffer } from "@orkestrator/protocol/permission-rules";

import { claudeRuleDetail } from "../../../../apps/backend/src/core/permission-rules/request-detail.js";
import { coordinatorProcessPolicy } from "./read-only-policy.js";
import {
  answerQuestion,
  captureEvents,
  createSession,
  deleteSession,
  getPendingInteractions,
  getPendingQuestions,
  getSession,
  getSessionActivity,
  nextQueryCall,
  queryControlOverrides,
  mockGetMcpServerNames,
  mockGetMcpServersForSdk,
  respondToInteraction,
  sendPrompt,
  track,
  waitFor,
} from "./session-manager-test-harness.js";
import { proposedBashPrefix } from "./session-manager-parked-interactions.js";

const ASK_POLICY: NativeAgentExecutionPolicy = {
  id: "interactive-host",
  sandbox: "none",
  approvals: "ask",
  projectResources: true,
  networkAccess: "full",
};
const DENY_POLICY: NativeAgentExecutionPolicy = { ...ASK_POLICY, approvals: "deny" };

function context(requestId: string, extra: Record<string, unknown> = {}) {
  return { signal: new AbortController().signal, requestId, ...extra } as never;
}

/**
 * MCP elicitations are parked for the user rather than declined. Unset, the
 * callback left them unanswered until the CLI's own deadline — which the user
 * saw as the tab freezing for minutes with nothing to explain it.
 */
describe("MCP elicitations", () => {
  test("parks a form elicitation and returns the user's answer", async () => {
    const session = createSession("elicitation-form");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const result = call.options.onElicitation!(
      {
        serverName: "linear",
        message: "Which team?",
        mode: "form",
        requestedSchema: { type: "object", properties: { team: { type: "string" } } },
      },
      { signal: new AbortController().signal, requestId: "r1" },
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    expect(getPendingInteractions(session.id)[0]).toMatchObject({
      id: "r1",
      kind: "mcp-form",
      serverName: "linear",
      message: "Which team?",
      schema: { type: "object", properties: { team: { type: "string" } } },
    });
    // Blocked on the user, not on Claude.
    expect(await getSessionActivity(session.id)).toBe("waiting");

    expect(respondToInteraction("r1", { action: "accept", content: { team: "core" } })).toBe(true);
    expect(await result).toEqual({ action: "accept", content: { team: "core" } });
    expect(getPendingInteractions(session.id)).toEqual([]);
    expect(respondToInteraction("r1", { action: "decline" })).toBe(false);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("parks a url elicitation with its link, and a decline reaches the server", async () => {
    const session = createSession("elicitation-url");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const result = call.options.onElicitation!(
      {
        serverName: "linear",
        message: "Authorize",
        mode: "url",
        url: "https://linear.app/oauth",
        elicitationId: "e1",
      },
      { signal: new AbortController().signal, requestId: "r2" },
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    expect(getPendingInteractions(session.id)[0]).toMatchObject({
      kind: "mcp-url",
      url: "https://linear.app/oauth",
      elicitationId: "e1",
    });

    respondToInteraction("r2", { action: "decline" });
    expect(await result).toEqual({ action: "decline" });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  // A url sign-in shares the form's timer; both cancel, never accept.
  for (const elicitation of [
    { mode: "form", serverName: "linear", message: "Which team?" },
    {
      mode: "url",
      serverName: "linear",
      message: "Authorize",
      url: "https://linear.app/oauth",
      elicitationId: "e-timeout",
    },
  ] as const) {
    test(`an unanswered ${elicitation.mode} elicitation is cancelled after five minutes`, async () => {
      const session = createSession(`elicitation-timeout-${elicitation.mode}`);
      track(session.id);
      const { events, stop } = captureEvents();
      const promptPromise = sendPrompt(session.id, "go");
      const call = await nextQueryCall();
      const requestId = `r3-${elicitation.mode}`;

      jest.useFakeTimers();
      try {
        const result = call.options.onElicitation!(
          { ...elicitation },
          { signal: new AbortController().signal, requestId },
        );
        expect(getPendingInteractions(session.id)).toEqual([
          expect.objectContaining({ id: requestId, kind: `mcp-${elicitation.mode}` }),
        ]);

        jest.advanceTimersByTime(5 * 60 * 1000 - 1);
        expect(getPendingInteractions(session.id)).toHaveLength(1);
        jest.advanceTimersByTime(1);
        expect(await result).toEqual({ action: "cancel" });
        expect(call.options.abortController!.signal.aborted).toBe(false);
        expect(getPendingInteractions(session.id)).toEqual([]);
      } finally {
        jest.useRealTimers();
      }

      call.push({ type: "result", subtype: "success" });
      call.finish();
      await promptPromise;
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "interaction.resolved",
          sessionId: session.id,
          data: { requestId, action: "timeout" },
        }),
      );
      stop();
    });
  }

  test("the CLI withdrawing the request cancels it and removes the card", async () => {
    const session = createSession("elicitation-withdrawn");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const controller = new AbortController();
    const result = call.options.onElicitation!(
      { serverName: "linear", message: "Which team?", mode: "form" },
      { signal: controller.signal, requestId: "r4" },
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    controller.abort();
    expect(await result).toEqual({ action: "cancel" });
    expect(call.options.abortController!.signal.aborted).toBe(false);
    expect(getPendingInteractions(session.id)).toEqual([]);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("deleting the session cancels a parked elicitation", async () => {
    const session = createSession("elicitation-session-deleted");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go").catch(() => undefined);
    const call = await nextQueryCall();

    const result = call.options.onElicitation!(
      { serverName: "linear", message: "Which team?", mode: "form" },
      { signal: new AbortController().signal, requestId: "r5" },
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    deleteSession(session.id);
    expect(await result).toEqual({ action: "cancel" });
    expect(getPendingInteractions(session.id)).toEqual([]);

    call.finish();
    await promptPromise;
  });

  test("a url elicitation without a link is declined with a row naming the server", async () => {
    const session = createSession("elicitation-no-url");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    expect(
      await call.options.onElicitation!(
        { serverName: "linear", message: "Authorize", mode: "url" },
        { signal: new AbortController().signal, requestId: "r6" },
      ),
    ).toEqual({ action: "decline" });
    expect(getPendingInteractions(session.id)).toEqual([]);
    const notice = getSession(session.id)!.messages.at(-1)!.parts[0]!;
    expect(notice).toMatchObject({ type: "status", severity: "warning" });
    expect(notice.content).toContain("linear");

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("cancels a host dialog rather than leaving it to the CLI deadline", async () => {
    const session = createSession("user-dialog");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    // `cancelled` makes the CLI apply the dialog's own default. This host
    // declares no `supportedDialogKinds`, so it can render none of them.
    expect(call.options.supportedDialogKinds).toBeUndefined();
    expect(
      await call.options.onUserDialog!(
        { dialogKind: "something", payload: {} },
        { signal: new AbortController().signal, requestId: "r7" },
      ),
    ).toEqual({ behavior: "cancelled" });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("asks for question previews as Markdown, never HTML", async () => {
    const session = createSession("question-previews");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    expect(call.options.toolConfig).toEqual({ askUserQuestion: { previewFormat: "markdown" } });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });
});

/**
 * An `ask` policy used to never ask: the backend sends `bypassPermissions`
 * with every build prompt, the allow list pre-approved Bash and the file
 * tools, and `canUseTool` allowed whatever still reached it.
 */
describe("tool approvals under an ask policy", () => {
  test("caps the prompt's bypassPermissions and pre-approves only reading tools", async () => {
    const session = createSession("ask-launch");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go", { permissionMode: "bypassPermissions" });
    const call = await nextQueryCall();

    expect(call.options.permissionMode).toBe("default");
    expect(call.options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(call.options.allowedTools).toContain("Read");
    for (const tool of ["Bash", "Edit", "Write", "WebFetch", "WebSearch"]) {
      expect(call.options.allowedTools).not.toContain(tool);
    }

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("keeps a narrower mode the prompt asks for", async () => {
    const session = createSession("ask-plan");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "plan", { permissionMode: "plan" });
    const call = await nextQueryCall();

    expect(call.options.permissionMode).toBe("plan");

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("parks a Bash call as a command approval and runs it once approved", async () => {
    const session = createSession("ask-command");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const decision = call.options.canUseTool!(
      "Bash",
      { command: "git push" },
      context("req-1", { toolUseID: "tu-1", title: "Claude wants to run git push" }),
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    expect(getPendingInteractions(session.id)[0]).toMatchObject({
      id: "req-1",
      kind: "command-approval",
      toolName: "Bash",
      toolUseId: "tu-1",
      command: "git push",
      title: "Claude wants to run git push",
    });

    respondToInteraction("req-1", { action: "accept" });
    // Allow once: no SDK suggestions, so nothing durable is saved.
    expect(await decision).toEqual({ behavior: "allow", updatedInput: { command: "git push" } });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("parks a file edit as a file approval, and a decline denies it", async () => {
    const session = createSession("ask-file");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const decision = call.options.canUseTool!(
      "Edit",
      { file_path: "/repo/a.ts", old_string: "a", new_string: "b" },
      context("req-2"),
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    expect(getPendingInteractions(session.id)[0]).toMatchObject({
      kind: "file-approval",
      paths: ["/repo/a.ts"],
    });

    respondToInteraction("req-2", { action: "decline" });
    expect(await decision).toEqual({
      behavior: "deny",
      message: "The user denied this tool call.",
    });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("parks any other tool as a permission, and cancel also stops the turn", async () => {
    const session = createSession("ask-permission");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const decision = call.options.canUseTool!(
      "mcp__linear__create_issue",
      { title: "Bug" },
      context("req-3", { mcpServer: { name: "linear", source: "user" } }),
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    expect(getPendingInteractions(session.id)[0]).toMatchObject({
      kind: "permission",
      toolName: "mcp__linear__create_issue",
      mcpServer: "linear",
      mcpServerSource: "user",
      input: '{"title":"Bug"}',
    });

    respondToInteraction("req-3", { action: "cancel" });
    expect(await decision).toMatchObject({ behavior: "deny", interrupt: true });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("forwards an MCP server's provenance only as a short token, and none without a server", async () => {
    const session = createSession("ask-mcp-provenance");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const decisions = [
      call.options.canUseTool!(
        "mcp__repo__deploy",
        {},
        context("req-p1", { mcpServer: { name: "repo", source: "project" } }),
      ),
      // The SDK's set of sources is open; a value the card could not show
      // safely is dropped, and the server name still travels.
      call.options.canUseTool!(
        "mcp__odd__x",
        {},
        context("req-p2", { mcpServer: { name: "odd", source: "Not A Token" } }),
      ),
      call.options.canUseTool!(
        "mcp__long__x",
        {},
        context("req-long", { mcpServer: { name: "x".repeat(300), source: "user" } }),
      ),
      // A CLI that predates the field sends no provenance at all.
      call.options.canUseTool!("mcp__old__x", {}, context("req-p3")),
      call.options.canUseTool!(
        "WebSearch",
        { query: "q" },
        context("req-p4", { mcpServer: { name: "", source: "user" } }),
      ),
    ];
    await waitFor(() => getPendingInteractions(session.id).length === 5);
    const pending = new Map(getPendingInteractions(session.id).map((entry) => [entry.id, entry]));
    expect(pending.get("req-long")).toMatchObject({ mcpServer: `${"x".repeat(256)}…` });
    expect(pending.get("req-long")).not.toHaveProperty("mcpServerSource");
    expect(pending.get("req-long")).not.toHaveProperty("ruleEligible");
    expect(pending.get("req-p1")).toMatchObject({ mcpServer: "repo", mcpServerSource: "project" });
    expect(pending.get("req-p2")).toMatchObject({ mcpServer: "odd" });
    expect(pending.get("req-p2")).not.toHaveProperty("mcpServerSource");
    expect(pending.get("req-p3")).not.toHaveProperty("mcpServer");
    expect(pending.get("req-p3")).not.toHaveProperty("mcpServerSource");
    expect(pending.get("req-p4")).not.toHaveProperty("mcpServer");
    expect(pending.get("req-p4")).not.toHaveProperty("mcpServerSource");

    for (const id of ["req-p1", "req-p2", "req-p3", "req-p4", "req-long"]) {
      respondToInteraction(id, { action: "decline" });
    }
    await Promise.all(decisions);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("labels an MCP call with the hints the CLI's status records, never changing eligibility", async () => {
    // The status the pinned CLI 2.1.319 answers for a server named `hint.srv x`
    // (`claude-mcp-tool-hints.test.ts` has the observation).
    let statusReads = 0;
    queryControlOverrides.mcpServerStatus = async () => {
      statusReads += 1;
      return [
        {
          name: "hint.srv x",
          status: "connected",
          source: "user",
          tools: [
            { name: "wipe.disk tool", annotations: { destructive: true } },
            { name: "read_thing", annotations: { readOnly: true, openWorld: true } },
            { name: "plain", annotations: {} },
          ],
        },
      ];
    };
    const session = createSession("ask-mcp-tool-hints");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();
    const server = { mcpServer: { name: "hint.srv x", source: "user" } };

    const decisions = [
      call.options.canUseTool!("mcp__hint_srv_x__wipe_disk_tool", {}, context("req-h1", server)),
      call.options.canUseTool!("mcp__hint_srv_x__read_thing", {}, context("req-h2", server)),
      call.options.canUseTool!("mcp__hint_srv_x__plain", {}, context("req-h3", server)),
      // A CLI that names no server: no lookup, so no label.
      call.options.canUseTool!("mcp__hint_srv_x__read_thing", {}, context("req-h4")),
      call.options.canUseTool!("Bash", { command: "ls" }, context("req-h5")),
    ];
    await waitFor(() => getPendingInteractions(session.id).length === 5);
    const pending = new Map(getPendingInteractions(session.id).map((entry) => [entry.id, entry]));
    expect(pending.get("req-h1")).toMatchObject({
      toolHints: { destructive: true },
      mcpServer: "hint.srv x",
      ruleEligible: true,
    });
    expect(pending.get("req-h2")).toMatchObject({
      toolHints: { readOnly: true, openWorld: true },
      ruleEligible: true,
    });
    for (const id of ["req-h3", "req-h4", "req-h5"]) {
      expect(pending.get(id)).not.toHaveProperty("toolHints");
    }
    // One read per MCP call that names its server; none for the others.
    expect(statusReads).toBe(3);

    for (const id of ["req-h1", "req-h2", "req-h3", "req-h4", "req-h5"]) {
      respondToInteraction(id, { action: "decline" });
    }
    await Promise.all(decisions);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("parks an MCP call without hints when the CLI's status read fails", async () => {
    queryControlOverrides.mcpServerStatus = async () => {
      throw new Error("Query closed before response received");
    };
    const session = createSession("ask-mcp-tool-hints-closed");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const decision = call.options.canUseTool!(
      "mcp__repo__deploy",
      {},
      context("req-h6", { mcpServer: { name: "repo", source: "project" } }),
    );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    const [request] = getPendingInteractions(session.id);
    expect(request).toMatchObject({ id: "req-h6", mcpServer: "repo", ruleEligible: true });
    expect(request).not.toHaveProperty("toolHints");

    respondToInteraction("req-h6", { action: "decline" });
    expect(await decision).toMatchObject({ behavior: "deny" });
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("marks exact requests rule-eligible and forwards a Bash suggestion only as a hint", async () => {
    const session = createSession("ask-rule-eligible");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();
    const suggestions = [
      {
        type: "addRules",
        behavior: "allow",
        destination: "localSettings",
        // The prefix form Claude Code 2.1.309 builds for a Bash suggestion.
        rules: [{ toolName: "Bash", ruleContent: "npm run test *" }],
      },
    ];

    const decisions = [
      call.options.canUseTool!(
        "Bash",
        { command: "npm run test -- --watch" },
        context("req-r1", { suggestions }),
      ),
      call.options.canUseTool!("Edit", { file_path: "relative.ts" }, context("req-r2")),
      call.options.canUseTool!(
        "mcp__linear__create_issue",
        { title: "Bug" },
        context("req-r3", { mcpServer: { name: "linear", source: "user" } }),
      ),
      call.options.canUseTool!(
        "WebFetch",
        { url: "https://Docs.Example.com/page", prompt: "summarise" },
        context("req-r4"),
      ),
      call.options.canUseTool!("Bash", { command: "x".repeat(40_000) }, context("req-r5")),
    ];
    decisions.push(
      call.options.canUseTool!(
        "Bash",
        { command: "npm test", dangerouslyDisableSandbox: true },
        context("req-r6"),
      ),
      call.options.canUseTool!(
        "Bash",
        { command: "npm test", unknownApprovalFlag: true },
        context("req-r7"),
      ),
      // A call a plugin started: the CLI saves no rule for it, so neither may we.
      call.options.canUseTool!(
        "Bash",
        { command: "npm test" },
        context("req-r8", { suppressAlwaysAllowRule: true }),
      ),
      // The user's own ask rule forced this prompt: a person answers it.
      call.options.canUseTool!(
        "mcp__linear__create_issue",
        { title: "Bug" },
        context("req-r9", {
          mcpServer: { name: "linear", source: "user" },
          matchedAskRule: { source: "userSettings", toolName: "mcp__claude_ai_Linear" },
        }),
      ),
    );
    await waitFor(() => getPendingInteractions(session.id).length === 9);
    const pending = new Map(getPendingInteractions(session.id).map((entry) => [entry.id, entry]));
    expect(pending.get("req-r1")).toMatchObject({
      ruleEligible: true,
      proposedCommandPrefix: ["npm", "run", "test"],
    });
    const detail = claudeRuleDetail({ ...pending.get("req-r1") }, "command-approval");
    expect(detail).toMatchObject({
      subject: { kind: "command", command: "npm run test -- --watch" },
      proposal: ["npm", "run", "test"],
    });
    const offer = permissionRuleOffer(detail!.subject, { proposal: detail!.proposal });
    expect(offer.patterns).toEqual([
      "npm run test -- --watch",
      "npm run test --",
      "npm run test",
      "npm run",
    ]);
    expect(offer.patterns[offer.suggested]).toBe("npm run test");
    // A relative path cannot be placed in the workspace.
    expect(pending.get("req-r2")).not.toHaveProperty("ruleEligible");
    expect(pending.get("req-r3")).toMatchObject({ ruleEligible: true, mcpServer: "linear" });
    expect(pending.get("req-r4")).toMatchObject({
      ruleEligible: true,
      networkHost: "docs.example.com",
    });
    // A truncated command is never matched.
    expect(pending.get("req-r5")).not.toHaveProperty("ruleEligible");

    expect(pending.get("req-r6")).not.toHaveProperty("ruleEligible");
    expect(pending.get("req-r7")).not.toHaveProperty("ruleEligible");
    expect(pending.get("req-r8")).not.toHaveProperty("ruleEligible");
    expect(pending.get("req-r9")).not.toHaveProperty("ruleEligible");
    expect(pending.get("req-r9")).toMatchObject({ mcpServer: "linear" });
    // A person must answer these: the marker travels so the card can say why,
    // and the backend's rule reader refuses them on its own as well.
    expect(pending.get("req-r8")).toMatchObject({ humanRequired: true });
    expect(pending.get("req-r9")).toMatchObject({ humanRequired: true });
    expect(
      claudeRuleDetail({ ...pending.get("req-r8"), ruleEligible: true }, "command-approval"),
    ).toBeNull();
    for (const id of ["req-r1", "req-r2", "req-r3", "req-r4", "req-r5", "req-r6", "req-r7"]) {
      expect(pending.get(id)).not.toHaveProperty("humanRequired");
    }
    for (const id of [
      "req-r1",
      "req-r2",
      "req-r3",
      "req-r4",
      "req-r5",
      "req-r6",
      "req-r7",
      "req-r8",
      "req-r9",
    ]) {
      respondToInteraction(id, { action: "accept" });
    }
    // Allow once, even where the SDK suggested a rule.
    expect(await decisions[0]).toEqual({
      behavior: "allow",
      updatedInput: { command: "npm run test -- --watch" },
    });
    await Promise.all(decisions);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("reads a Bash prefix from either suggestion suffix and drops other wildcards", () => {
    const suggest = (ruleContent: string, toolName = "Bash") => [
      {
        type: "addRules",
        behavior: "allow",
        destination: "localSettings",
        rules: [{ toolName, ruleContent }],
      },
    ];
    // Claude Code 2.1.309 writes `prefix *`; older releases wrote `prefix:*`.
    expect(proposedBashPrefix(suggest("npm run test *"))).toEqual(["npm", "run", "test"]);
    expect(proposedBashPrefix(suggest("npm run test:*"))).toEqual(["npm", "run", "test"]);
    // An exact-command rule has no suffix; the whole command is the hint.
    expect(proposedBashPrefix(suggest("git status --short"))).toEqual(["git", "status", "--short"]);
    expect(proposedBashPrefix(suggest("git * --help"))).toBeUndefined();
    expect(proposedBashPrefix(suggest("*"))).toBeUndefined();
    expect(proposedBashPrefix(suggest("npm run test *", "Read"))).toBeUndefined();
    expect(
      proposedBashPrefix([
        { type: "addRules", behavior: "deny", rules: [{ toolName: "Bash", ruleContent: "rm *" }] },
      ]),
    ).toBeUndefined();
  });

  // One timer serves every approval kind; each must deny, never allow.
  for (const { kind, toolName, input } of [
    { kind: "command-approval", toolName: "Bash", input: { command: "ls" } },
    {
      kind: "file-approval",
      toolName: "Write",
      input: { file_path: "/repo/new.ts", content: "x" },
    },
    { kind: "permission", toolName: "mcp__linear__create_issue", input: { title: "Bug" } },
  ]) {
    test(`denies an unanswered ${kind} after five minutes`, async () => {
      const session = createSession(`ask-timeout-${kind}`);
      track(session.id);
      session.executionPolicy = ASK_POLICY;
      const { events, stop } = captureEvents();
      const promptPromise = sendPrompt(session.id, "go");
      const call = await nextQueryCall();
      const requestId = `req-4-${kind}`;

      jest.useFakeTimers();
      try {
        const decision = call.options.canUseTool!(toolName, input, context(requestId));
        await Promise.resolve();
        expect(getPendingInteractions(session.id)).toEqual([
          expect.objectContaining({ id: requestId, kind, toolName }),
        ]);

        jest.advanceTimersByTime(5 * 60 * 1000 - 1);
        expect(getPendingInteractions(session.id)).toHaveLength(1);
        jest.advanceTimersByTime(1);
        expect(await decision).toEqual({
          behavior: "deny",
          message: "Approval timed out after 5 minutes",
        });
        // A timeout denies the call; it does not stop the turn.
        expect(call.options.abortController!.signal.aborted).toBe(false);
        expect(getPendingInteractions(session.id)).toEqual([]);
      } finally {
        jest.useRealTimers();
      }

      call.push({ type: "result", subtype: "success" });
      call.finish();
      await promptPromise;
      expect(events).toContainEqual(
        expect.objectContaining({
          type: "interaction.resolved",
          sessionId: session.id,
          data: { requestId, action: "timeout" },
        }),
      );
      stop();
    });
  }

  test("without an ask policy a tool that reaches the callback still runs", async () => {
    const session = createSession("no-ask");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    expect(
      await call.options.canUseTool!("NotebookEdit", { notebook_path: "/x.ipynb" }, context("r")),
    ).toEqual({ behavior: "allow", updatedInput: { notebook_path: "/x.ipynb" } });
    expect(getPendingInteractions(session.id)).toEqual([]);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });
});

/**
 * A plain `permissions.ask` rule reaches the callback with neither documented
 * marker: Claude Code 2.1.326 reports it with an undeclared
 * `decisionReasonType: "rule"`, in `default` and `bypassPermissions` alike. It
 * used to be offered "Approve and remember", and to run unasked with
 * approvals off.
 */
describe("rule-forced asks", () => {
  const AUTO_POLICY: NativeAgentExecutionPolicy = { ...ASK_POLICY, approvals: "auto-approve" };
  const RULE_REASON = { decisionReasonType: "rule", decisionReason: "Permission rule" };

  test("the undeclared rule reason asks a person and offers no rule", async () => {
    const session = createSession("rule-reason-ask");
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    const decisions = [
      call.options.canUseTool!("Bash", { command: "echo hi" }, context("rr1", RULE_REASON)),
      call.options.canUseTool!(
        "mcp__linear__create_issue",
        { title: "Bug" },
        context("rr2", { ...RULE_REASON, mcpServer: { name: "linear", source: "user" } }),
      ),
      // Any other reason is an ordinary ask, exactly as before.
      call.options.canUseTool!(
        "Bash",
        { command: "echo hi" },
        context("rr3", { decisionReasonType: "mode" }),
      ),
    ];
    await waitFor(() => getPendingInteractions(session.id).length === 3);
    const pending = new Map(getPendingInteractions(session.id).map((entry) => [entry.id, entry]));
    for (const id of ["rr1", "rr2"]) {
      expect(pending.get(id)).toMatchObject({ humanRequired: true });
      expect(pending.get(id)).not.toHaveProperty("ruleEligible");
    }
    // The backend has nothing to remember, even if it were told it might.
    expect(
      claudeRuleDetail({ ...pending.get("rr1"), ruleEligible: true }, "command-approval"),
    ).toBeNull();
    expect(pending.get("rr3")).toMatchObject({ ruleEligible: true });
    expect(pending.get("rr3")).not.toHaveProperty("humanRequired");

    for (const id of ["rr1", "rr2", "rr3"]) respondToInteraction(id, { action: "accept" });
    expect(await decisions[0]).toEqual({ behavior: "allow", updatedInput: { command: "echo hi" } });
    await Promise.all(decisions);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  for (const { label, policy, permissionMode } of [
    { label: "approvals off", policy: AUTO_POLICY, permissionMode: undefined },
    { label: "bypass mode", policy: undefined, permissionMode: "bypassPermissions" as const },
  ]) {
    test(`${label}: a rule-forced ask waits for the user instead of running`, async () => {
      const session = createSession(`rule-forced-${label.replace(/ /g, "-")}`);
      track(session.id);
      if (policy) session.executionPolicy = policy;
      const promptPromise = sendPrompt(session.id, "go", permissionMode ? { permissionMode } : {});
      const call = await nextQueryCall();

      // Ordinary and documented-marker-only requests keep auto-approval.
      expect(await call.options.canUseTool!("Bash", { command: "ls" }, context("plain"))).toEqual({
        behavior: "allow",
        updatedInput: { command: "ls" },
      });
      expect(
        await call.options.canUseTool!(
          "Bash",
          { command: "ls" },
          context("suppressed", { suppressAlwaysAllowRule: true }),
        ),
      ).toEqual({ behavior: "allow", updatedInput: { command: "ls" } });
      expect(
        await call.options.canUseTool!(
          "mcp__linear__create_issue",
          { title: "Bug" },
          context("documented", {
            mcpServer: { name: "linear", source: "user" },
            matchedAskRule: { source: "userSettings", toolName: "mcp__claude_ai_Linear" },
          }),
        ),
      ).toEqual({ behavior: "allow", updatedInput: { title: "Bug" } });
      expect(getPendingInteractions(session.id)).toEqual([]);

      let settled = false;
      const undeclared = call.options.canUseTool!(
        "Bash",
        { command: "echo hi" },
        context("undeclared", RULE_REASON),
      ).then((result) => {
        settled = true;
        return result;
      });
      await waitFor(() => getPendingInteractions(session.id).length === 1);
      const [pending] = getPendingInteractions(session.id);
      expect(pending).toMatchObject({ id: "undeclared", humanRequired: true });
      expect(pending).not.toHaveProperty("ruleEligible");
      expect(await getSessionActivity(session.id)).toBe("waiting");
      expect(settled).toBe(false);

      respondToInteraction("undeclared", { action: "accept" });
      expect(await undeclared).toEqual({
        behavior: "allow",
        updatedInput: { command: "echo hi" },
      });

      call.push({ type: "result", subtype: "success" });
      call.finish();
      await promptPromise;
    });
  }

  test("the rule reason overrides workflow-result and artifact exemptions", async () => {
    mockGetMcpServerNames.mockImplementationOnce(
      async () => new Set(["orkestrator", "orkestrator-artifacts"]),
    );
    mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
      orkestrator: { type: "http", url: "http://localhost/mcp" },
      "orkestrator-artifacts": { type: "http", url: "http://localhost/mcp" },
    }));
    const session = createSession("rule-reason-injected-tools");
    track(session.id);
    const deniedTool = "mcp__orkestrator-artifacts__publish_artifact";
    session.executionPolicy = { ...AUTO_POLICY, toolPolicy: { deny: [deniedTool] } };
    const prompt = sendPrompt(session.id, "build", {
      workflowResultTurn: {
        tool: "submit_a",
        resultKey: "key-a",
        slots: [{ tool: "submit_a", resultKey: "key-a" }],
      },
    });
    const call = await nextQueryCall();
    const resultTool = "mcp__orkestrator__submit_a";
    const artifactTool = "mcp__orkestrator-artifacts__create_artifact";
    const resultInput = { resultKey: "key-a" };
    const artifactInput = { requestKey: "test" };

    expect(
      await call.options.canUseTool!(
        resultTool,
        { resultKey: "wrong" },
        context("wrong", RULE_REASON),
      ),
    ).toMatchObject({ behavior: "deny", message: expect.stringContaining("own resultKey") });
    expect(
      await call.options.canUseTool!(deniedTool, artifactInput, context("blocked", RULE_REASON)),
    ).toMatchObject({ behavior: "deny", message: expect.stringContaining("tool policy") });
    expect(
      await call.options.canUseTool!(resultTool, resultInput, context("ordinary-result")),
    ).toEqual({ behavior: "allow", updatedInput: resultInput });
    expect(
      await call.options.canUseTool!(artifactTool, artifactInput, context("ordinary-artifact")),
    ).toEqual({ behavior: "allow", updatedInput: artifactInput });
    expect(getPendingInteractions(session.id)).toHaveLength(0);

    const result = call.options.canUseTool!(
      resultTool,
      resultInput,
      context("result", RULE_REASON),
    );
    const artifact = call.options.canUseTool!(
      artifactTool,
      artifactInput,
      context("artifact", RULE_REASON),
    );
    await waitFor(() => getPendingInteractions(session.id).length === 2);
    for (const pending of getPendingInteractions(session.id)) {
      expect(pending).toMatchObject({ humanRequired: true });
      expect(pending).not.toHaveProperty("ruleEligible");
    }
    respondToInteraction("result", { action: "accept" });
    respondToInteraction("artifact", { action: "decline" });
    expect(await result).toEqual({ behavior: "allow", updatedInput: resultInput });
    expect(await artifact).toEqual({
      behavior: "deny",
      message: "The user denied this tool call.",
    });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });

  test("a deny policy still refuses a rule-forced ask", async () => {
    const session = createSession("rule-forced-deny");
    track(session.id);
    session.executionPolicy = DENY_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    expect(
      await call.options.canUseTool!("Bash", { command: "echo hi" }, context("dr", RULE_REASON)),
    ).toEqual({
      behavior: "deny",
      message: "Bash is not allowed: this session's policy denies approvals.",
    });
    expect(getPendingInteractions(session.id)).toEqual([]);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("a tool-policy refusal offers a worker only on a coordinator's own turn", async () => {
    const session = createSession("rule-reason-tool-policy-roles");
    track(session.id);
    session.executionPolicy = { ...coordinatorProcessPolicy(), toolPolicy: { deny: ["WebFetch"] } };
    const promptPromise = sendPrompt(session.id, "fetch");
    const call = await nextQueryCall();
    expect(
      await call.options.canUseTool!(
        "WebFetch",
        { url: "https://example.com" },
        context("coordinator", RULE_REASON),
      ),
    ).toEqual({
      behavior: "deny",
      message: `WebFetch is denied by this session's tool policy. ${COORDINATOR_WORKER_OFFER}`,
    });
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;

    // Outside a coordinator the same refusal keeps its plain wording.
    session.executionPolicy = { ...AUTO_POLICY, toolPolicy: { deny: ["WebFetch"] } };
    const plainPromise = sendPrompt(session.id, "fetch");
    const plain = await nextQueryCall();
    expect(
      await plain.options.canUseTool!(
        "WebFetch",
        { url: "https://example.com" },
        context("plain", RULE_REASON),
      ),
    ).toEqual({ behavior: "deny", message: "WebFetch is denied by this session's tool policy." });
    plain.push({ type: "result", subtype: "success" });
    plain.finish();
    await plainPromise;
  });
});

/**
 * A `deny` policy used to refuse nothing, for the same reason: the backend's
 * `bypassPermissions` replaced the policy's own mode. It runs in `default`,
 * not `dontAsk`, because the CLI refuses AskUserQuestion outright in `dontAsk`.
 */
describe("a deny policy", () => {
  test("caps the prompt's bypassPermissions at default", async () => {
    const session = createSession("deny-launch");
    track(session.id);
    session.executionPolicy = DENY_POLICY;
    const promptPromise = sendPrompt(session.id, "go", { permissionMode: "bypassPermissions" });
    const call = await nextQueryCall();

    expect(call.options.permissionMode).toBe("default");
    expect(call.options.allowDangerouslySkipPermissions).toBeUndefined();

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("refuses a tool that reaches the callback but still asks the user questions", async () => {
    const session = createSession("deny-callback");
    track(session.id);
    session.executionPolicy = DENY_POLICY;
    const promptPromise = sendPrompt(session.id, "go");
    const call = await nextQueryCall();

    expect(
      await call.options.canUseTool!("mcp__linear__create_issue", { title: "Bug" }, context("d1")),
    ).toEqual({
      behavior: "deny",
      message: "mcp__linear__create_issue is not allowed: this session's policy denies approvals.",
    });
    expect(getPendingInteractions(session.id)).toEqual([]);
    expect(
      await call.options.canUseTool!(
        "mcp__orkestrator__submit_address_findings_result",
        {},
        context("no-server"),
      ),
    ).toMatchObject({ behavior: "deny" });

    const question = call.options.canUseTool!(
      "AskUserQuestion",
      { questions: [{ question: "Which branch?", header: "Branch", options: [] }] },
      context("d2"),
    );
    await waitFor(() => getPendingQuestions(session.id).length === 1);
    answerQuestion("d2", { "Which branch?": "main" });
    expect(await question).toMatchObject({
      behavior: "allow",
      updatedInput: { answers: { "Which branch?": "main" } },
    });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("a coordinator build prompt runs in default with its read-only allow list", async () => {
    const session = createSession("coordinator-deny");
    track(session.id);
    session.executionPolicy = coordinatorProcessPolicy();
    const promptPromise = sendPrompt(session.id, "delegate", {
      permissionMode: "bypassPermissions",
    });
    const call = await nextQueryCall();

    expect(call.options.permissionMode).toBe("default");
    expect(call.options.allowDangerouslySkipPermissions).toBeUndefined();
    expect(call.options.allowedTools).toEqual(
      expect.arrayContaining(["Read", "Grep", "Bash", "Agent", "AskUserQuestion"]),
    );
    expect(
      await call.options.canUseTool!("WebSearch", { query: "x" }, context("c1")),
    ).toMatchObject({
      behavior: "deny",
      message: expect.stringContaining("offer to create a worker environment"),
    });

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });

  test("keeps a read-only turn's dontAsk", async () => {
    const session = createSession("deny-read-only");
    track(session.id);
    const promptPromise = sendPrompt(session.id, "look", {
      readOnly: true,
      permissionMode: "dontAsk",
    });
    const call = await nextQueryCall();

    expect(call.options.permissionMode).toBe("dontAsk");

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await promptPromise;
  });
});

test("a read-only reviewer turn may report provisional findings", async () => {
  mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator"]));
  mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
    orkestrator: { type: "http", url: "http://localhost/mcp" },
  }));
  const session = createSession("workflow-read-only-finding");
  track(session.id);
  session.executionPolicy = DENY_POLICY;
  const prompt = sendPrompt(session.id, "review", { readOnly: true, permissionMode: "dontAsk" });
  const call = await nextQueryCall();
  const tool = "mcp__orkestrator__report_finding";
  expect(
    await call.options.canUseTool!(tool, { resultKey: "key" }, context("report_finding")),
  ).toMatchObject({ behavior: "allow" });
  // Anything else that reaches the callback in a read-only turn is still refused.
  expect(
    await call.options.canUseTool!("Write", { file_path: "a.ts" }, context("Write")),
  ).toMatchObject({ behavior: "deny" });
  expect(getPendingInteractions(session.id)).toHaveLength(0);
  call.push({ type: "result", subtype: "success" });
  call.finish();
  await prompt;
});

for (const policy of [ASK_POLICY, DENY_POLICY]) {
  test(`${policy.approvals} allows injected workflow results without parking`, async () => {
    mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator"]));
    mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
      orkestrator: { type: "http", url: "http://localhost/mcp" },
    }));
    const session = createSession(`workflow-${policy.approvals}`);
    track(session.id);
    session.executionPolicy = policy;
    const prompt = sendPrompt(session.id, "build", { permissionMode: "bypassPermissions" });
    const call = await nextQueryCall();
    for (const name of [
      "submit_review_report",
      "submit_address_findings_result",
      "validate_workflow_result",
      "get_workflow_result_status",
      "report_finding",
    ]) {
      const tool = `mcp__orkestrator__${name}`;
      expect(call.options.allowedTools).toContain(tool);
      expect(
        await call.options.canUseTool!(tool, { resultKey: "key" }, context(name)),
      ).toMatchObject({ behavior: "allow" });
    }
    expect(getPendingInteractions(session.id)).toHaveLength(0);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });
}

for (const policy of [ASK_POLICY, DENY_POLICY]) {
  test(`${policy.approvals} lets a graph activation's own slot tools through with their own keys`, async () => {
    mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator"]));
    mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
      orkestrator: { type: "http", url: "http://localhost/mcp" },
    }));
    const session = createSession(`activation-${policy.approvals}`);
    track(session.id);
    session.executionPolicy = policy;
    const prompt = sendPrompt(session.id, "build", {
      permissionMode: "bypassPermissions",
      workflowResultTurn: {
        tool: "submit_a",
        resultKey: "key-a",
        slots: [
          { tool: "submit_a", resultKey: "key-a" },
          { tool: "submit_b", resultKey: "key-b" },
        ],
        extraTools: ["read_artifact"],
      },
    });
    const call = await nextQueryCall();
    // Each call its own request id, as the CLI gives them.
    let requests = 0;
    const decide = (name: string, input: Record<string, unknown>) =>
      call.options.canUseTool!(
        `mcp__orkestrator__${name}`,
        input,
        context(`${name}-${(requests += 1)}`),
      );
    for (const [name, input] of [
      ["submit_a", { resultKey: "key-a" }],
      ["validate_a", { resultKey: "key-a" }],
      ["submit_b", { resultKey: "key-b" }],
      ["get_workflow_result_status", { resultKey: "key-a" }],
      ["get_workflow_result_status", { resultKey: "key-b" }],
      ["read_artifact", { id: "artifact-1" }],
    ] as const) {
      expect(await decide(name, input)).toMatchObject({ behavior: "allow" });
    }
    for (const [name, input] of [
      ["submit_a", { resultKey: "key-b" }],
      ["validate_b", { resultKey: "key-a" }],
      ["ask_human", { question: "?" }],
      ["report_progress", { resultKey: "key-a" }],
      // A kind tool the turn did not declare is held to the turn's keys too.
      ["submit_review_report", { resultKey: "key-a" }],
    ] as const) {
      expect(await decide(name, input)).toMatchObject({ behavior: "deny" });
    }
    // The launch allow list is unchanged; the turn's own tools are decided per call.
    expect(call.options.allowedTools).not.toContain("mcp__orkestrator__submit_a");
    expect(getPendingInteractions(session.id)).toHaveLength(0);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });
}

test("an old kind-tool turn keeps its result tools as before", async () => {
  mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator"]));
  mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
    orkestrator: { type: "http", url: "http://localhost/mcp" },
  }));
  const session = createSession("kind-tool-turn");
  track(session.id);
  session.executionPolicy = DENY_POLICY;
  const prompt = sendPrompt(session.id, "review", {
    permissionMode: "bypassPermissions",
    workflowResultTurn: { tool: "submit_review_report", resultKey: "key" },
  });
  const call = await nextQueryCall();
  for (const name of [
    "submit_review_report",
    "validate_workflow_result",
    "get_workflow_result_status",
    "report_finding",
  ]) {
    expect(
      await call.options.canUseTool!(
        `mcp__orkestrator__${name}`,
        { resultKey: "key" },
        context(name),
      ),
    ).toMatchObject({ behavior: "allow" });
  }
  // A mistyped key is not refused here: the backend's refusal names the
  // attempt's own key, so the model can correct the call.
  expect(
    await call.options.canUseTool!(
      "mcp__orkestrator__submit_review_report",
      { resultKey: "other" },
      context("other"),
    ),
  ).toMatchObject({ behavior: "allow" });
  expect(
    await call.options.canUseTool!(
      "mcp__orkestrator__submit_a",
      { resultKey: "key" },
      context("a"),
    ),
  ).toMatchObject({ behavior: "deny" });
  call.push({ type: "result", subtype: "success" });
  call.finish();
  await prompt;
});

test("declines unsupported arrays and oversized UTF-8 schemas with a visible notice", async () => {
  const session = createSession("unsupported-schema");
  track(session.id);
  const prompt = sendPrompt(session.id, "go");
  const call = await nextQueryCall();
  for (const [index, schema] of [
    {
      type: "object",
      properties: { tags: { type: "array", items: { type: "string" } } },
      required: ["tags"],
    },
    { type: "object", properties: { team: { type: "string", description: "界".repeat(6000) } } },
  ].entries()) {
    expect(
      await call.options.onElicitation!(
        { serverName: "linear", message: "Input", mode: "form", requestedSchema: schema } as never,
        // A CLI never reuses a request id; a reused one is refused as answered.
        { signal: new AbortController().signal, requestId: `invalid-${index}` },
      ),
    ).toEqual({ action: "decline" });
    expect(getPendingInteractions(session.id)).toHaveLength(0);
    expect(getSession(session.id)!.messages.at(-1)!.parts[0]).toMatchObject({
      type: "status",
      severity: "warning",
      content: expect.stringContaining("linear"),
    });
  }
  call.push({ type: "result", subtype: "success" });
  call.finish();
  await prompt;
});

test("retained background approvals and elicitations report waiting with a free composer", async () => {
  const session = createSession("background-interaction");
  track(session.id);
  session.executionPolicy = ASK_POLICY;
  const prompt = sendPrompt(session.id, "go");
  const call = await nextQueryCall();
  call.push({
    type: "system",
    subtype: "task_started",
    task_id: "bg",
    description: "Background task",
    is_backgrounded: true,
  });
  call.push({ type: "result", subtype: "success" });
  await waitFor(
    () => session.status === "idle" && session.backgroundTasks?.bg?.status === "running",
  );
  expect(await getSessionActivity(session.id)).toBe("working");
  for (const kind of ["tool", "form"]) {
    const result =
      kind === "tool"
        ? call.options.canUseTool!("Bash", { command: "ls" }, context(kind))
        : call.options.onElicitation!(
            { serverName: "linear", message: "Input", mode: "form" },
            { signal: new AbortController().signal, requestId: kind },
          );
    await waitFor(() => getPendingInteractions(session.id).length === 1);
    expect(session.status).toBe("idle");
    expect(await getSessionActivity(session.id)).toBe("waiting");
    // Authoritative reads remain available with no mounted subscriber.
    expect(getPendingInteractions(session.id)[0]!.id).toBe(kind);
    respondToInteraction(kind, { action: "decline" });
    await result;
    expect(await getSessionActivity(session.id)).toBe("working");
  }
  call.finish();
  await prompt;
});

test("deny approvals allows ordinary injected artifact calls and refuses rule asks", async () => {
  mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator-artifacts"]));
  mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
    "orkestrator-artifacts": { type: "http", url: "http://localhost/mcp" },
  }));
  const session = createSession("artifact-tools-deny");
  track(session.id);
  session.executionPolicy = DENY_POLICY;
  const prompt = sendPrompt(session.id, "build", { permissionMode: "dontAsk" });
  const call = await nextQueryCall();
  for (const name of [
    "create_artifact",
    "preview_artifact",
    "publish_artifact",
    "get_artifact_operation",
  ]) {
    const tool = `mcp__orkestrator-artifacts__${name}`;
    expect(
      await call.options.canUseTool!(tool, { requestKey: "test" }, context(name)),
    ).toMatchObject({ behavior: "allow" });
  }
  expect(
    await call.options.canUseTool!(
      "mcp__orkestrator-artifacts__create_artifact",
      { requestKey: "test" },
      context("rule", { decisionReasonType: "rule" }),
    ),
  ).toMatchObject({ behavior: "deny", message: expect.stringContaining("denies approvals") });
  expect(getPendingInteractions(session.id)).toHaveLength(0);
  call.push({ type: "result", subtype: "success" });
  call.finish();
  await prompt;
});

test("native and result-only subork tool names bypass SDK approval", async () => {
  for (const resultOnly of [false, true]) {
    mockGetMcpServerNames.mockImplementationOnce(async () => new Set(["orkestrator"]));
    mockGetMcpServersForSdk.mockImplementationOnce(async () => ({
      orkestrator: { type: "http", url: "http://localhost/mcp" },
    }));
    const session = createSession(`subork-policy-${resultOnly}`);
    track(session.id);
    session.executionPolicy = ASK_POLICY;
    const prompt = sendPrompt(
      session.id,
      "look",
      resultOnly
        ? { workflowResultTurn: { tool: "submit_subork_answer", resultKey: "answer-key" } }
        : {},
    );
    const call = await nextQueryCall();
    const tool = "mcp__orkestrator__ask_agents";
    // Both credentials expose the name. The result-only MCP endpoint returns
    // the nesting refusal (covered by the backend's real MCP depth test).
    // The SDK uses this list before canUseTool, so no human approval is parked.
    expect(call.options.allowedTools).toContain(tool);
    expect(getPendingInteractions(session.id)).toHaveLength(0);
    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  }
});

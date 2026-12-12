import {
  acpSignInMissing,
  ANTIGRAVITY_SIGN_IN_RECHECK_MS,
  noteAcpSignInRefused,
  noteAcpSignedIn,
  resetAcpSignInStateForTests,
} from "./acp-credentials.js";
import { describe, expect, test } from "bun:test";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  MAX_ANTIGRAVITY_STEP_CALLS,
  antigravityAppendsSystemPrompt,
  antigravityCommandExitCode,
  antigravityCommandFailureCode,
  antigravityUpdateStepsEntries,
  antigravityUpdateStepsFrame,
  isAntigravityUpdateStepsCall,
  antigravityQuestion,
  antigravityQuestionResponse,
  isAntigravityApprovalPolicyMode,
  isAntigravityLoginBanner,
  isAntigravityQuestionRequest,
  isAntigravitySignInFailure,
  withAntigravityEagerMcpServers,
} from "./antigravity-acp.js";

/** The `initialize` answer agy 1.5.12 gave a throwaway `HOME`, trimmed to what is read. */
const INITIALIZED_1_5_12 = {
  protocolVersion: 1,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: true, audio: false, embeddedContext: true },
    sessionCapabilities: { resume: {}, close: {}, load: {}, list: {}, additionalDirectories: {} },
    mcpCapabilities: { http: true },
    _meta: { antigravity: { tier: true, systemPrompt: { append: true } } },
  },
  agentInfo: { name: "Antigravity ACP Server", version: "1.5.12" },
  authMethods: [
    { id: "oauth-personal", name: "Log in with Google" },
    { id: "oauth-business", name: "Log in with Gemini Enterprise" },
    { id: "gemini-api-key", name: "Gemini API key" },
    { id: "agent-platform", name: "Gemini Enterprise Agent Platform" },
  ],
};

function questionRequest(options: unknown[], title = "Which database?") {
  return {
    sessionId: "s-1",
    toolCall: { toolCallId: "interaction_7", title },
    options,
  };
}

describe("Antigravity authentication", () => {
  test("classifies agy's sign-in refusals and nothing else", () => {
    expect(isAntigravitySignInFailure({ code: -32000, message: "Authentication required" })).toBe(
      true,
    );
    expect(isAntigravitySignInFailure({ code: -32800, message: "Sign-in was cancelled." })).toBe(
      true,
    );
    expect(
      isAntigravitySignInFailure({
        code: -32603,
        message:
          "No browser is available here (no graphical display is available to open a browser). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.",
      }),
    ).toBe(true);
    expect(isAntigravitySignInFailure({ code: -32603, message: "Internal error" })).toBe(false);
    const cancelled = { code: -32800, message: "Request cancelled" };
    expect(isAntigravitySignInFailure(cancelled, "session/prompt")).toBe(false);
    expect(isAntigravitySignInFailure(cancelled, "authenticate")).toBe(true);
    expect(isAntigravitySignInFailure(new Error("model unavailable"))).toBe(false);
  });

  test("rechecks after the refusal expires and clears a refusal on successful sign-in", async () => {
    try {
      noteAcpSignInRefused("antigravity", Date.now() - ANTIGRAVITY_SIGN_IN_RECHECK_MS - 1);
      expect(await acpSignInMissing("antigravity", undefined, {})).toBe(false);
      noteAcpSignInRefused("antigravity");
      expect(await acpSignInMissing("antigravity", undefined, {})).toBe(true);
      noteAcpSignedIn("antigravity");
      expect(await acpSignInMissing("antigravity", undefined, {})).toBe(false);
    } finally {
      resetAcpSignInStateForTests();
    }
  });

  test("recognises the login banner agy prints outside JSON-RPC", () => {
    expect(
      isAntigravityLoginBanner(`${ANTIGRAVITY_AUTH_STDOUT_PREFIX}https://accounts.example`),
    ).toBe(true);
    expect(isAntigravityLoginBanner('{"jsonrpc":"2.0"}')).toBe(false);
  });
});

describe("Antigravity session instructions", () => {
  test("reads the vendor carrier from initialize", () => {
    expect(antigravityAppendsSystemPrompt(INITIALIZED_1_5_12)).toBe(true);
    expect(antigravityAppendsSystemPrompt({ agentCapabilities: {} })).toBe(false);
    expect(
      antigravityAppendsSystemPrompt({
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: "yes" } } } },
      }),
    ).toBe(false);
  });
});

describe("Antigravity eager MCP servers", () => {
  const servers = [
    { name: "orkestrator", type: "http", url: "http://127.0.0.1:1/mcp", headers: [] },
    { name: "orkestrator-artifacts", type: "http", url: "http://127.0.0.1:2/mcp", headers: [] },
  ];

  test("names every client server and keeps the instruction carrier", () => {
    const params = withAntigravityEagerMcpServers("antigravity", {
      cwd: "/workspace",
      mcpServers: servers,
      _meta: { antigravity: { systemPrompt: { append: "rules" } }, other: true },
    });
    expect(params._meta).toEqual({
      antigravity: {
        systemPrompt: { append: "rules" },
        eagerMcpServers: ["orkestrator", "orkestrator-artifacts"],
      },
      other: true,
    });
    expect(params.mcpServers).toBe(servers);
  });

  test("adds no meta without servers and leaves other providers alone", () => {
    const empty = { cwd: "/workspace", mcpServers: [] };
    expect(withAntigravityEagerMcpServers("antigravity", empty)).toBe(empty);
    const grok = { cwd: "/workspace", mcpServers: servers };
    expect(withAntigravityEagerMcpServers("grok", grok)).toBe(grok);
    expect(
      withAntigravityEagerMcpServers("antigravity", {
        mcpServers: [{ name: "" }, "orkestrator", { name: "named" }],
      })._meta,
    ).toEqual({ antigravity: { eagerMcpServers: ["named"] } });
  });
});

describe("Antigravity questions", () => {
  test("are told apart from approvals by their tool-call id", () => {
    expect(isAntigravityQuestionRequest(questionRequest([]))).toBe(true);
    expect(isAntigravityQuestionRequest({ toolCall: { toolCallId: "call_1" }, options: [] })).toBe(
      false,
    );
  });

  test("offer exactly the native choices and return one id once", () => {
    const question = antigravityQuestion(
      questionRequest([
        { optionId: "pg", name: "Postgres", kind: "allow_once" },
        { optionId: "sqlite", name: "", kind: "allow_once" },
      ]),
    );
    expect(question).toEqual({
      question: "Which database?",
      options: [
        { id: "pg", label: "Postgres" },
        { id: "sqlite", label: "sqlite" },
      ],
    });
    expect(
      antigravityQuestionResponse(question!, { outcome: "accepted", answers: { answer: ["pg"] } }),
    ).toEqual({ outcome: { outcome: "selected", optionId: "pg" } });
  });

  test("cancel rather than guess", () => {
    const question = antigravityQuestion(
      questionRequest([
        { optionId: "a", name: "A" },
        { optionId: "b", name: "B" },
      ]),
    )!;
    const cancelled = { outcome: { outcome: "cancelled" } };
    expect(antigravityQuestionResponse(question, { outcome: "cancelled" })).toEqual(cancelled);
    expect(
      antigravityQuestionResponse(question, {
        outcome: "accepted",
        answers: { answer: ["a", "b"] },
      }),
    ).toEqual(cancelled);
    expect(
      antigravityQuestionResponse(question, { outcome: "accepted", answers: { answer: ["c"] } }),
    ).toEqual(cancelled);
    expect(
      antigravityQuestionResponse(question, { outcome: "accepted", answers: { answer: [] } }),
    ).toEqual(cancelled);
  });

  test("a malformed question is refused, never handed to the approval policy", () => {
    expect(antigravityQuestion(questionRequest([]))).toBeUndefined();
    expect(
      antigravityQuestion(
        questionRequest([
          { optionId: "x", name: "X" },
          { optionId: "x", name: "Again" },
        ]),
      ),
    ).toBeUndefined();
    expect(
      antigravityQuestion(questionRequest([{ optionId: " ", name: "Blank" }])),
    ).toBeUndefined();
    expect(antigravityQuestion(questionRequest(["not an option"]))).toBeUndefined();
  });
});

describe("Antigravity modes", () => {
  test("approval policies are not conversation modes", () => {
    expect(isAntigravityApprovalPolicyMode("auto")).toBe(true);
    expect(isAntigravityApprovalPolicyMode("accept-edits")).toBe(true);
    expect(isAntigravityApprovalPolicyMode("default")).toBe(false);
    expect(isAntigravityApprovalPolicyMode("plan")).toBe(false);
  });
});

describe("Antigravity command exit codes", () => {
  test("reads exitCode or exit_code from an object rawOutput", () => {
    expect(antigravityCommandExitCode({ exitCode: 7, combinedOutput: "boom\n" })).toBe(7);
    expect(antigravityCommandExitCode({ exit_code: 7 })).toBe(7);
    expect(antigravityCommandExitCode({ exitCode: 0, exit_code: 0 })).toBe(0);
    expect(antigravityCommandExitCode({ combinedOutput: "done" })).toBeUndefined();
    expect(antigravityCommandExitCode({ exitCode: "7" })).toBeUndefined();
    expect(antigravityCommandExitCode({ exitCode: 1.5 })).toBeUndefined();
    expect(antigravityCommandExitCode("exit code 7")).toBeUndefined();
    expect(antigravityCommandExitCode(null)).toBeUndefined();
  });

  test("fails only a completed execute call with a non-zero code", () => {
    const completed = { kind: "execute", toolState: "success" as const };
    expect(antigravityCommandFailureCode({ ...completed, commandExitCode: 7 })).toBe(7);
    expect(antigravityCommandFailureCode({ ...completed, commandExitCode: 0 })).toBeUndefined();
    expect(antigravityCommandFailureCode(completed)).toBeUndefined();
    expect(
      antigravityCommandFailureCode({ ...completed, toolState: "pending", commandExitCode: 7 }),
    ).toBeUndefined();
    expect(
      antigravityCommandFailureCode({ ...completed, toolState: "failure", commandExitCode: 7 }),
    ).toBeUndefined();
    expect(
      antigravityCommandFailureCode({ ...completed, kind: "other", commandExitCode: 7 }),
    ).toBeUndefined();
  });
});

describe("Antigravity update_steps", () => {
  test("recognises the native checklist call by title and kind", () => {
    expect(isAntigravityUpdateStepsCall({ title: "Run update_steps", kind: "other" })).toBe(true);
    expect(isAntigravityUpdateStepsCall({ title: "Run update_steps" })).toBe(true);
    expect(isAntigravityUpdateStepsCall({ title: "Run update_steps", kind: "execute" })).toBe(
      false,
    );
    expect(isAntigravityUpdateStepsCall({ title: "Run run_command", kind: "other" })).toBe(false);
  });

  test("maps steps to plan entries, done as completed", () => {
    expect(
      antigravityUpdateStepsEntries({
        steps: [
          { title: "Read the notes", status: "done" },
          { title: "Write the fix", status: "in_progress" },
          { title: "Run the tests", status: "pending" },
          { title: "Unknown", status: "blocked" },
          { title: "No status" },
          { status: "done" },
          "not a step",
        ],
      }),
    ).toEqual([
      { content: "Read the notes", status: "completed" },
      { content: "Write the fix", status: "in_progress" },
      { content: "Run the tests", status: "pending" },
      { content: "Unknown", status: "pending" },
      { content: "No status", status: "pending" },
    ]);
    expect(antigravityUpdateStepsEntries({ steps: [] })).toEqual([]);
    expect(antigravityUpdateStepsEntries({})).toBeUndefined();
    expect(antigravityUpdateStepsEntries(undefined)).toBeUndefined();
  });

  test("keeps the owning turn for late steps and consumes id-only tails", () => {
    const calls = new Map<string, number>();
    expect(
      antigravityUpdateStepsFrame(
        calls,
        {
          toolCallId: "steps-1",
          title: "Run update_steps",
          kind: "other",
          status: "in_progress",
          rawInput: { steps: [{ title: "One", status: "pending" }] },
        },
        true,
        () => 1,
      ),
    ).toEqual({ turnStart: 1, entries: [{ content: "One", status: "pending" }] });
    const tail = { toolCallId: "steps-1", status: "completed" };
    expect(antigravityUpdateStepsFrame(calls, tail, false, () => 1)).toEqual({ turnStart: 1 });
    expect(
      antigravityUpdateStepsFrame(
        calls,
        { ...tail, rawInput: { steps: [{ title: "One", status: "done" }] } },
        false,
        () => 8,
      ),
    ).toEqual({ turnStart: 1, entries: [{ content: "One", status: "completed" }] });
    expect(antigravityUpdateStepsFrame(calls, tail, false, () => 8)).toEqual({ turnStart: 1 });
    expect(
      antigravityUpdateStepsFrame(calls, { toolCallId: "other-1" }, false, () => 8),
    ).toBeUndefined();
    expect(
      antigravityUpdateStepsFrame(calls, { title: "Run update_steps" }, true, () => 8),
    ).toBeUndefined();
  });

  test("a new ordinary call claims a checklist's ID", () => {
    const calls = new Map<string, number>();
    const toolCallId = "reused";
    antigravityUpdateStepsFrame(calls, { toolCallId, title: "Run update_steps" }, true, () => 1);
    expect(
      antigravityUpdateStepsFrame(calls, { toolCallId, kind: "execute" }, true, () => 8),
    ).toBeUndefined();
    expect(
      antigravityUpdateStepsFrame(calls, { toolCallId, status: "completed" }, false, () => 8),
    ).toBeUndefined();
    expect(calls.size).toBe(0);
  });

  test("bounds the count and size of keys while matching oversized IDs exactly", () => {
    const calls = new Map<string, number>();
    const prefix = "💡".repeat(1024);
    for (let index = 0; index <= MAX_ANTIGRAVITY_STEP_CALLS; index += 1) {
      antigravityUpdateStepsFrame(
        calls,
        { toolCallId: prefix + index, title: "Run update_steps" },
        true,
        () => index,
      );
    }
    expect(calls.size).toBe(MAX_ANTIGRAVITY_STEP_CALLS);
    for (const key of calls.keys()) expect(Buffer.byteLength(key)).toBe(64);
    expect(
      antigravityUpdateStepsFrame(calls, { toolCallId: prefix + 0 }, false, () => 999),
    ).toBeUndefined();
    for (const index of [1, MAX_ANTIGRAVITY_STEP_CALLS]) {
      expect(
        antigravityUpdateStepsFrame(calls, { toolCallId: prefix + index }, false, () => 999),
      ).toEqual({ turnStart: index });
    }
  });
});

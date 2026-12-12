import { describe, expect, jest, test } from "bun:test";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

// Must precede every bridge import below: `acp-prompt.js` pulls in
// `acp-context.js`, which resolves `ACP_PROVIDER` at module scope and throws
// without it. Keep this first.
import "./testing/unit-test-env.js";
import {
  ONE_PIXEL_PNG,
  here,
  nativeFetch,
  sharedBridge,
  spawnBridge,
  stopChild,
  temporaryDirectory,
  waitFor,
  waitForExit,
  activityBody,
} from "./acp-test-harness.js";
import { formatAcpRpcError } from "./acp-errors.js";
import {
  FLATTENED_RETRIABLE_PROVIDER_SUFFIX,
  RETRIABLE_PROVIDER_ERROR,
  flattenedRetriableProviderTail,
  requestPromptWithRetriableProviderRetries,
  retriableProviderError,
  structuredPromptInstruction,
  turnTerminalError,
} from "./acp-prompt.js";
import { PROMPT_TIMEOUT_MS, type AcpProcess, type SessionState } from "./acp-context.js";

// One bridge for every test that neither restarts it, reads its state
// directory, nor needs its own working directory; each opens its own session,
// and the agent switches are per test.
const shared = sharedBridge();

describe("retriableProviderError and limits", () => {
  test.each([
    "RetriableError: [resource_exhausted] Error",
    "RetriableError: [unavailable] PING timed out",
    "Grok is temporarily overloaded. Please try again in a moment. (HTTP 503)",
    "Model is temporarily overloaded. Try again in a moment.",
  ])("retries %s", (message) => {
    expect(retriableProviderError(new Error(message))).toBe(true);
  });

  test.each([
    "RetriableError: [resource_exhausted] You've hit your usage limit",
    "RetriableError: [resource_exhausted] API rate limit reached",
    "RetriableError: [resource_exhausted] Quota exceeded",
    "RetriableError: [unavailable] Please log in again",
    "subscription:free-usage-exhausted",
    "Rate limited",
  ])("never retries %s", (message) => {
    expect(retriableProviderError(new Error(message))).toBe(false);
  });

  test("a flattened tail naming a limit stays in the transcript", () => {
    const part = {
      type: "text" as const,
      content: "Answer.\n\nError: RetriableError: [resource_exhausted] usage limit reached",
      sourcePartId: "part",
      sourceMessageId: "message",
    };
    const state = {
      messages: [{ id: "message", role: "assistant", content: part.content, parts: [part] }],
    } as unknown as SessionState;
    expect(flattenedRetriableProviderTail(state)).toBeNull();
  });

  test("the overload sentence in assistant text proves nothing", () => {
    expect(
      RETRIABLE_PROVIDER_ERROR.test(
        "Grok is temporarily overloaded. Please try again in a moment.",
      ),
    ).toBe(false);
  });
});

describe("turnTerminalError", () => {
  test("an expired request fails the turn whatever the agent then answered", () => {
    for (const stopReason of ["end_turn", "cancelled"] as const) {
      expect(turnTerminalError({ expiredRequestPromptSequence: 3 }, stopReason, 3)).toMatch(
        /went unanswered for 5 minutes$/,
      );
    }
    // An expiry in an earlier turn says nothing about this one.
    expect(turnTerminalError({ expiredRequestPromptSequence: 2 }, "end_turn", 3)).toBeUndefined();
  });

  test("the user's own cancel is never a failure", () => {
    expect(
      turnTerminalError(
        { retryCancelledPromptSequence: 3, expiredRequestPromptSequence: 3 },
        "cancelled",
        3,
      ),
    ).toBeUndefined();
    expect(turnTerminalError({ retryCancelledPromptSequence: 2 }, "cancelled", 3)).toMatch(
      / cancelled the turn$/,
    );
  });
});

describe("structuredPromptInstruction", () => {
  const instruction = structuredPromptInstruction({
    type: "object",
    properties: { answer: { type: "string" } },
  });

  test("binds the schema to the final message and carries it verbatim", () => {
    expect(instruction).toContain(
      "End your turn with exactly one JSON value matching this JSON Schema.",
    );
    expect(instruction).toContain("no Markdown fence and no commentary around it");
    expect(instruction).toContain('{"type":"object","properties":{"answer":{"type":"string"}}}');
  });

  /*
   * Cursor and Grok write a structured answer into the same text channel the
   * user is watching. Forbidding commentary outright left a multi-minute
   * structured turn — a Multi Review reviewer — showing nothing at all until it
   * finished. Turn output is recovered from the *last* well-formed document, so
   * prose before it was always safe.
   */
  test("permits prose progress updates but not drafted JSON", () => {
    expect(instruction).toContain(
      "Before that final message you may send ordinary prose progress updates.",
    );
    expect(instruction).toContain("never send a JSON object or array as a progress update");
    expect(instruction).toContain("never draft or preview the final value");
  });
});

describe("the prompt deadline a paused request is capped by", () => {
  test("is when session/prompt times out, and only while it is outstanding", async () => {
    const start = 1_800_000_000_000;
    jest.useFakeTimers();
    jest.setSystemTime(new Date(start));
    try {
      const timeouts: number[] = [];
      let settle!: { answer: (value: unknown) => void; fail: (error: Error) => void };
      const child = {
        request: (_method: string, _params: unknown, timeoutMs: number) => {
          timeouts.push(timeoutMs);
          return new Promise((answer, fail) => {
            settle = { answer, fail };
          });
        },
      } as unknown as AcpProcess;
      const state = { messages: [] } as unknown as SessionState;
      const prompt = { sessionId: "vendor-session", prompt: [] };

      const answered = requestPromptWithRetriableProviderRetries(
        state,
        child,
        prompt,
        1,
        undefined,
      );
      expect(timeouts).toEqual([PROMPT_TIMEOUT_MS]);
      expect(state.promptDeadlineAt).toBe(start + PROMPT_TIMEOUT_MS);
      settle.answer({ stopReason: "end_turn" });
      await answered;
      expect(state.promptDeadlineAt).toBeUndefined();

      jest.advanceTimersByTime(1_000);
      const failed = requestPromptWithRetriableProviderRetries(state, child, prompt, 2, undefined);
      expect(state.promptDeadlineAt).toBe(start + 1_000 + PROMPT_TIMEOUT_MS);
      settle.fail(new Error("agent exited"));
      await expect(failed).rejects.toThrow("agent exited");
      expect(state.promptDeadlineAt).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  test("runs on a pausable clock when the request can move its timeout", async () => {
    const start = 1_800_000_000_000;
    jest.useFakeTimers();
    jest.setSystemTime(new Date(start));
    try {
      const moves: number[] = [];
      let settle!: (value: unknown) => void;
      const child = {
        request: (
          _method: string,
          _params: unknown,
          _timeoutMs: number,
          _signal: AbortSignal | undefined,
          onTimeoutArmed?: (rearm: (timeoutAt: number) => void) => void,
        ) => {
          onTimeoutArmed?.((timeoutAt) => moves.push(timeoutAt));
          return new Promise((answer) => {
            settle = answer;
          });
        },
      } as unknown as AcpProcess;
      const state = {
        messages: [],
        approvals: new Map(),
        interactions: new Map(),
      } as unknown as SessionState;

      const answered = requestPromptWithRetriableProviderRetries(
        state,
        child,
        { sessionId: "vendor-session", prompt: [] },
        1,
        undefined,
      );
      expect(state.promptTurnClock).toBeDefined();
      expect(state.promptDeadlineAt).toBe(start + PROMPT_TIMEOUT_MS);
      // Nothing is held, so the timeout the request armed is left alone.
      expect(moves).toEqual([]);
      settle({ stopReason: "end_turn" });
      await answered;
      expect(state.promptTurnClock).toBeUndefined();
      expect(state.promptDeadlineAt).toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("ACP bridge", () => {
  test("classifies resource_exhausted and unavailable provider errors as retriable", () => {
    expect(RETRIABLE_PROVIDER_ERROR.test("RetriableError: [resource_exhausted] Error")).toBe(true);
    expect(RETRIABLE_PROVIDER_ERROR.test("RetriableError: [unavailable] PING timed out")).toBe(
      true,
    );
    expect(
      RETRIABLE_PROVIDER_ERROR.test("GoogleGenerativeAIFetchError: [unavailable] PING timed out"),
    ).toBe(true);
    expect(RETRIABLE_PROVIDER_ERROR.test("permission denied: [invalid_argument] Error")).toBe(
      false,
    );
    expect(retriableProviderError(new Error("RetriableError: [unavailable] PING timed out"))).toBe(
      true,
    );
    expect(retriableProviderError(new Error("cursor ACP session/prompt timed out"))).toBe(false);

    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Completed the first safe step.\n\nError: RetriableError: [unavailable] PING timed out",
      ),
    ).toBe(true);
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Error: GoogleGenerativeAIFetchError: [resource_exhausted] Error",
      ),
    ).toBe(true);
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test("Error: RetriableError: [invalid_argument] Error"),
    ).toBe(false);
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Error: RetriableError: [unavailable] PING timed out\n\nMore assistant text",
      ),
    ).toBe(false);
  });

  // Both classifiers recognise the same provider failure arriving over two
  // transports: a typed `session/prompt` rejection and Cursor's flattening bug.
  // A separator only one of them accepts would retry the RPC form while
  // reporting the flattened form as a finished turn, leaving the raw provider
  // serialization in the transcript. They must agree character for character.
  test("both retriable-provider classifiers accept the same code separators", () => {
    // `\n` included: a provider that wraps the detail onto its own line is the
    // same failure, and the flattened detail stays bounded to one line either
    // way, so accepting it costs no extra transcript.
    for (const separator of [" ", "  ", "\t", " \t ", "\n", "\r\n", " \n\t"]) {
      const detail = `RetriableError: [unavailable]${separator}PING timed out`;
      expect(RETRIABLE_PROVIDER_ERROR.test(detail)).toBe(true);
      expect(FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(`Answer.\n\nError: ${detail}`)).toBe(true);
    }
    // An empty or whitespace-only detail is retriable to neither: there is
    // nothing after the code to distinguish a real failure from prose that
    // merely names one. Two-or-more spaces used to disagree — flattened's
    // `[^\n]+` treated them as a detail while RPC's `\S` did not.
    for (const blank of ["", " ", "  ", "   ", "\t", " \t ", "\n", "\n  "]) {
      const detail = `RetriableError: [unavailable]${blank}`;
      expect(RETRIABLE_PROVIDER_ERROR.test(detail)).toBe(false);
      expect(FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(`Answer.\n\nError: ${detail}`)).toBe(false);
    }
  });

  test("does not consume a later assistant paragraph as provider-error detail", () => {
    const answer = "Answer.\n\nError: RetriableError: [unavailable]\n\nActual successful response";

    expect(RETRIABLE_PROVIDER_ERROR.test(answer)).toBe(false);
    expect(FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(answer)).toBe(false);
    expect(answer.replace(FLATTENED_RETRIABLE_PROVIDER_SUFFIX, "")).toBe(answer);
  });

  test("keeps RPC error formatting from crossing the retry paragraph boundary", () => {
    const wrapped = formatAcpRpcError({
      message: "RetriableError: [unavailable]\nPING timed out",
    });
    const separateParagraph = formatAcpRpcError({
      message: "RetriableError: [unavailable]\n\nActual successful response",
    });

    expect(RETRIABLE_PROVIDER_ERROR.test(wrapped)).toBe(true);
    expect(RETRIABLE_PROVIDER_ERROR.test(separateParagraph)).toBe(false);
  });

  // The flattened detail is deliberately bounded to the final line. A provider
  // error that carries its own stack trace is left in the transcript and the
  // turn ends, rather than being stripped and retried: assistant text is
  // model-controlled, so a pattern that swallowed trailing lines could delete a
  // real answer. This pins that trade-off so widening it stays a conscious act.
  test("leaves a multi-line provider error detail unmatched rather than over-stripping", () => {
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Answer.\n\nError: RetriableError: [unavailable] PING timed out\n    at Socket.onTimeout",
      ),
    ).toBe(false);
    // The first line alone still matches, so a provider that drops the trace is
    // unaffected by the bound.
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Answer.\n\nError: RetriableError: [unavailable] PING timed out",
      ),
    ).toBe(true);
  });

  // The false-positive direction of the broadened detail matcher. An assistant
  // answer that quotes a provider error must survive: stripping it would delete
  // real work and silently re-run a turn that already succeeded.
  test("preserves an assistant answer that quotes a provider error", () => {
    // Fenced, which is how an agent reporting a log actually renders it.
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "The upstream call fails with:\n\n```\nError: RetriableError: [unavailable] PING timed out\n```",
      ),
    ).toBe(false);
    // Indented, quoted, or mid-paragraph citations are equally not tail errors.
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Root cause:\n\n> Error: RetriableError: [unavailable] PING timed out",
      ),
    ).toBe(false);
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "It logged `Error: RetriableError: [unavailable] PING timed out` on every retry.",
      ),
    ).toBe(false);
    // A single newline is not the `\n\n` boundary the flattened chunk arrives
    // with, so a wrapped sentence ending in the same words is left alone too.
    expect(
      FLATTENED_RETRIABLE_PROVIDER_SUFFIX.test(
        "Summary:\nError: RetriableError: [unavailable] PING timed out",
      ),
    ).toBe(false);
  });

  test("ignores an agent's live echo of the user prompt", async () => {
    await shared.agentEnv({ FAKE_ACP_ECHO_USER_PROMPT: "1" });
    const bridge = shared;
    const created = (await nativeFetch(`${bridge.base}/session/create`, {
      method: "POST",
      headers: bridge.headers,
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);

    await nativeFetch(`${bridge.base}/session/${created.id}/prompt`, {
      method: "POST",
      headers: bridge.headers,
      body: JSON.stringify({ prompt: "DIRECT:Answered" }),
    });
    const session = await waitFor(
      async () =>
        nativeFetch(`${bridge.base}/session/${created.id}`, { headers: bridge.headers }).then(
          (response) => response.json(),
        ) as Promise<{
          status: string;
          messages: Array<{ role: string; content: string }>;
        }>,
      (value) => value.status === "idle",
    );

    // The bridge already pushed the authoritative user message, so the echo
    // must neither append a second bubble nor double the prompt text inside
    // the first one.
    expect(session.messages.map((message) => [message.role, message.content])).toEqual([
      ["user", "DIRECT:Answered"],
      ["assistant", "Answered"],
    ]);
  });

  test("drives an ACP session and rehydrates a parked permission", async () => {
    const { base, headers } = shared;

    const unauthorized = await nativeFetch(`${base}/session/create`, { method: "POST" });
    expect(unauthorized.status).toBe(401);
    const createdResponse = await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
    });
    expect(createdResponse.status).toBe(201);
    const created = (await createdResponse.json()) as { id: string };
    shared.track(created.id);

    const promptResponse = await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "Do the work" }),
    });
    expect(promptResponse.status).toBe(202);
    const approval = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{
          approvals: Array<{ id: string; title: string; options: unknown[] }>;
        }>,
      (value) => value.approvals.length === 1,
    );
    expect(approval.approvals[0]?.title).toBe("Run safe command");
    // ACP's own shape: the agent's options are the choices, and no Codex
    // envelope claims a file-system grant the request never named.
    expect(approval.approvals[0]?.options).toEqual([
      { optionId: "once", name: "Allow once", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ]);
    expect(approval.approvals[0]).not.toHaveProperty("approvalId");
    expect(approval.approvals[0]).not.toHaveProperty("permissions");

    const resolveResponse = await nativeFetch(
      `${base}/session/${created.id}/approvals/${approval.approvals[0]!.id}`,
      { method: "POST", headers, body: JSON.stringify({ decision: "approve" }) },
    );
    expect(resolveResponse.ok).toBe(true);
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string; messages: Array<{ content: string; parts: unknown[] }> }>,
      (value) => value.status === "idle",
    );
    // The answer after the tool call is the model's next response, so it is a
    // row of its own; the row that made the call carries no text.
    expect(session.messages.map((message) => message.content)).toEqual([
      "Do the work",
      "",
      "approved:once",
    ]);
    expect(session.messages.slice(1).flatMap((message) => message.parts)).toEqual([
      {
        type: "thinking",
        content: "Checking permission. ",
        sourcePartId: expect.any(String),
        sourceMessageId: expect.any(String),
        createdAt: expect.any(String),
      },
      {
        type: "tool-invocation",
        content: "Run safe command",
        sourcePartId: "tool:tool-1",
        sourceMessageId: expect.any(String),
        toolUseId: "tool-1",
        toolName: "execute",
        toolArgs: { command: "printf ok" },
        toolState: "success",
        toolTitle: "Run safe command",
        toolOutput: JSON.stringify({ exitCode: 0, stdout: "ok" }, null, 2),
        createdAt: expect.any(String),
      },
      {
        type: "text",
        content: "approved:once",
        sourcePartId: expect.any(String),
        sourceMessageId: expect.any(String),
        createdAt: expect.any(String),
      },
    ]);
  });

  test("reads ACP usage_update occupancy and PromptResponse.usage without Grok _meta", async () => {
    const stateDirectory = await temporaryDirectory();
    const first = await spawnBridge({ stateDirectory });
    const created = (await nativeFetch(`${first.base}/session/create`, {
      method: "POST",
      headers: first.headers,
      body: JSON.stringify({ clientSessionKey: "env-usage-acp:tab-1" }),
    }).then((response) => response.json())) as { id: string };

    type UsageSnapshot = {
      status: string;
      contextUsage?: Record<string, unknown>;
    };
    const readSession = async (base: string, headers: Record<string, string>) =>
      (await nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
        response.json(),
      )) as UsageSnapshot;

    expect(
      (
        await nativeFetch(`${first.base}/session/${created.id}/prompt`, {
          method: "POST",
          headers: first.headers,
          body: JSON.stringify({ prompt: "USAGE_ACP: report occupancy over ACP" }),
        })
      ).status,
    ).toBe(202);

    const session = await waitFor(
      () => readSession(first.base, first.headers),
      (value) => value.status === "idle" && value.contextUsage !== undefined,
    );
    expect(session.contextUsage).toMatchObject({
      usedTokens: 15_675,
      maximumTokens: 200_000,
      inputTokens: 10_000,
      outputTokens: 2_000,
      reasoningTokens: 300,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 45,
      costUsd: 0.042,
      source: "acp-fixture",
    });
    expect(session.contextUsage?.percentage).toBeCloseTo(7.8375);

    first.child.kill("SIGTERM");
    await waitForExit(first.child);
    const second = await spawnBridge({ stateDirectory });
    const restored = await readSession(second.base, second.headers);
    expect(restored.contextUsage).toMatchObject({
      usedTokens: 15_675,
      maximumTokens: 200_000,
      inputTokens: 10_000,
      outputTokens: 2_000,
      reasoningTokens: 300,
      cacheReadTokens: 5_000,
      cacheWriteTokens: 45,
      costUsd: 0.042,
      source: "acp-fixture",
    });
    expect(restored.contextUsage?.percentage).toBeCloseTo(7.8375);
  });

  test("reads ACP v2 idle state_update.usage without PromptResponse.usage", async () => {
    const bridge = shared;
    const created = (await nativeFetch(`${bridge.base}/session/create`, {
      method: "POST",
      headers: bridge.headers,
      body: JSON.stringify({ clientSessionKey: "env-usage-state:tab-1" }),
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);

    const readSession = async () =>
      (await nativeFetch(`${bridge.base}/session/${created.id}`, { headers: bridge.headers }).then(
        (response) => response.json(),
      )) as {
        status: string;
        contextUsage?: Record<string, unknown>;
      };

    expect(
      (
        await nativeFetch(`${bridge.base}/session/${created.id}/prompt`, {
          method: "POST",
          headers: bridge.headers,
          body: JSON.stringify({ prompt: "USAGE_STATE: complete over idle usage" }),
        })
      ).status,
    ).toBe(202);

    const session = await waitFor(
      readSession,
      (value) => value.status === "idle" && value.contextUsage !== undefined,
    );
    expect(session.contextUsage).toMatchObject({
      usedTokens: 8_000,
      inputTokens: 7_000,
      outputTokens: 1_000,
      reasoningTokens: 50,
      cacheReadTokens: 4_000,
      // Only the mid-turn `running` frame reported the cache write. The idle
      // frame that closes the turn omits it, so this value proves the two
      // reports merged instead of the later one replacing the earlier.
      cacheWriteTokens: 20,
      source: "acp-fixture",
    });
    expect(session.contextUsage).not.toHaveProperty("maximumTokens");
    expect(session.contextUsage).not.toHaveProperty("percentage");
    expect(session.contextUsage).not.toHaveProperty("costUsd");
  });

  test("fails a structured turn when one response exhausts the per-message limit", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clientSessionKey: "env-tools:tab-many-structured" }),
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);

    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "MANYPARTS: one oversized response",
        requestId: "many-structured-1",
        outputSchema: { type: "object" },
      }),
    });
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{
          status: string;
          error?: string;
          messages: Array<{ parts: Array<Record<string, unknown>> }>;
        }>,
      (value) => value.status === "error",
    );

    // A structured turn is worth exactly its complete output, so trimming it
    // has to fail rather than hand back a partial answer as a whole one. Rows
    // hold one response each, so only a single response this large trips it.
    expect(session.error).toContain("exceeded the transcript limit");
    expect(session.messages[1]?.parts).toHaveLength(512);
    expect(session.messages[1]?.parts.every((part) => part.type !== "tool-invocation")).toBe(true);
  });

  test("does not fail a structured turn whose back-to-back calls outnumber a row", async () => {
    // Ends with the turn still running, and closing a session whose turn never
    // answers its cancel waits out the whole cancel budget, so it gets its own bridge.
    const { base, headers } = await spawnBridge();
    const created = (await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ clientSessionKey: "env-tools:tab-many-calls-structured" }),
    }).then((response) => response.json())) as { id: string };

    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "MANYTOOLS: flood the turn",
        requestId: "many-calls-structured-1",
        outputSchema: { type: "object" },
      }),
    });
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{
          status: string;
          error?: string;
          messages: Array<{ parts: Array<Record<string, unknown>> }>;
        }>,
      (value) =>
        value.status !== "running" ||
        value.messages.some((message) =>
          message.parts.some((part) => part.toolUseId === "many-512"),
        ),
    );

    // No message id and no prose between them gives these calls no response
    // boundary. The row still closes at its soft bound, so nothing is trimmed
    // and the structured turn carries on.
    expect(session.status).toBe("running");
    expect(session.error).toBeUndefined();
    expect(session.messages.slice(1).map((message) => message.parts.length)).toEqual([256, 256, 1]);
  });

  test("deduplicates session creation and prompt dispatch by durable keys", async () => {
    const stateDirectory = await temporaryDirectory();
    const counterFile = resolve(stateDirectory, "prompts.log");
    const first = await spawnBridge({
      stateDirectory,
      env: { FAKE_ACP_COUNTER_FILE: counterFile },
    });
    const create = () =>
      nativeFetch(`${first.base}/session/create`, {
        method: "POST",
        headers: first.headers,
        body: JSON.stringify({ clientSessionKey: "env-1:tab-1" }),
      }).then((response) => response.json()) as Promise<{ id: string }>;
    const [created, duplicateCreation] = await Promise.all([create(), create()]);
    expect(duplicateCreation.id).toBe(created.id);

    const send = () =>
      nativeFetch(`${first.base}/session/${created.id}/prompt`, {
        method: "POST",
        headers: first.headers,
        body: JSON.stringify({ prompt: "DIRECT:once", requestId: "request-1" }),
      });
    expect((await send()).status).toBe(202);
    await waitFor(
      async () =>
        nativeFetch(`${first.base}/session/${created.id}`, { headers: first.headers }).then(
          (response) => response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "idle",
    );
    expect((await send()).status).toBe(202);
    expect((await fs.readFile(counterFile, "utf8")).trim().split("\n")).toEqual(["prompt"]);

    await stopChild(first.child);
    const second = await spawnBridge({
      stateDirectory,
      env: { FAKE_ACP_COUNTER_FILE: counterFile },
    });
    const restored = (await nativeFetch(`${second.base}/session/create`, {
      method: "POST",
      headers: second.headers,
      body: JSON.stringify({ clientSessionKey: "env-1:tab-1" }),
    }).then((response) => response.json())) as { id: string };
    expect(restored.id).toBe(created.id);
    const duplicateAfterRestart = await nativeFetch(`${second.base}/session/${created.id}/prompt`, {
      method: "POST",
      headers: second.headers,
      body: JSON.stringify({ prompt: "DIRECT:once", requestId: "request-1" }),
    });
    expect(duplicateAfterRestart.status).toBe(202);
    expect((await fs.readFile(counterFile, "utf8")).trim().split("\n")).toEqual(["prompt"]);
  });

  test("answers whether a request id was ever dispatched", async () => {
    const bridge = shared;
    const created = (await nativeFetch(`${bridge.base}/session/create`, {
      method: "POST",
      headers: bridge.headers,
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);
    const dispatchStatus = (requestId: string) =>
      nativeFetch(
        `${bridge.base}/session/${created.id}/dispatch?requestId=${encodeURIComponent(requestId)}`,
        { headers: bridge.headers },
      ).then((response) => response.json()) as Promise<{ dispatch: string }>;

    // A session this bridge created has a complete journal (see
    // `acp-dispatch-absent.test.ts`), so it can prove the id never arrived.
    expect(await dispatchStatus("never-sent")).toEqual({ dispatch: "absent" });
    // A blank id is a caller bug, not a claim about any turn.
    expect(
      await nativeFetch(`${bridge.base}/session/${created.id}/dispatch`, {
        headers: bridge.headers,
      }).then((response) => response.json()),
    ).toEqual({ dispatch: "unknown" });

    expect(
      (
        await nativeFetch(`${bridge.base}/session/${created.id}/prompt`, {
          method: "POST",
          headers: bridge.headers,
          body: JSON.stringify({ prompt: "DIRECT:done", requestId: "sent-1" }),
        })
      ).status,
    ).toBe(202);
    // True while the turn runs and after it finishes: both mean the bridge took
    // the prompt, which is the whole question.
    expect(await dispatchStatus("sent-1")).toMatchObject({ dispatch: "dispatched" });
    await waitFor(
      async () =>
        nativeFetch(`${bridge.base}/session/${created.id}`, { headers: bridge.headers }).then(
          (response) => response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "idle",
    );
    // A turn the agent ended itself carries no failure.
    expect(await dispatchStatus("sent-1")).toEqual({
      dispatch: "dispatched",
      turn: { state: "completed" },
    });
  });

  test("attaches the agent process without dispatching a turn", async () => {
    const directory = await temporaryDirectory();
    const stateDirectory = await temporaryDirectory();
    const lifecycleFile = resolve(directory, "attach-lifecycle.log");
    const counterFile = resolve(directory, "attach-prompts.log");
    const env = {
      FAKE_ACP_LIFECYCLE_FILE: lifecycleFile,
      FAKE_ACP_COUNTER_FILE: counterFile,
    };
    const first = await spawnBridge({ stateDirectory, env });
    const created = (await nativeFetch(`${first.base}/session/create`, {
      method: "POST",
      headers: first.headers,
      body: JSON.stringify({ clientSessionKey: "env-1:tab-1" }),
    }).then((response) => response.json())) as { id: string };
    await stopChild(first.child);

    // A restored session has no child, which is exactly the cold start that
    // used to run inside the prompt request's at-most-once window.
    const second = await spawnBridge({ stateDirectory, env });
    await nativeFetch(`${second.base}/session/create`, {
      method: "POST",
      headers: second.headers,
      body: JSON.stringify({ clientSessionKey: "env-1:tab-1" }),
    });
    const attach = () =>
      nativeFetch(`${second.base}/session/${created.id}/attach`, {
        method: "POST",
        headers: second.headers,
        body: "{}",
      });
    // Concurrent attaches share one spawn; without that they would each start
    // an agent and orphan the loser's process.
    const [a, b] = await Promise.all([attach(), attach()]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await a.json()).toEqual({ attached: true });

    const lifecycle = await fs.readFile(lifecycleFile, "utf8");
    expect(lifecycle.match(/^load:/gm)?.length ?? 0).toBe(1);
    // Attaching is not dispatching: no turn may have been handed to the agent.
    expect(await fs.readFile(counterFile, "utf8").catch(() => "")).toBe("");
    await expect(
      nativeFetch(`${second.base}/session/${created.id}`, {
        headers: second.headers,
      }).then((response) => response.json()),
    ).resolves.toMatchObject({
      status: "idle",
    });
  });

  test("keeps later attaches and prompts behind an in-flight session load", async () => {
    const directory = await temporaryDirectory();
    const lifecycleFile = resolve(directory, "attach-load-barrier-lifecycle.log");
    const counterFile = resolve(directory, "attach-load-barrier-prompts.log");
    await shared.agentEnv({
      FAKE_ACP_LIFECYCLE_FILE: lifecycleFile,
      FAKE_ACP_COUNTER_FILE: counterFile,
      FAKE_ACP_LOAD_DELAY_MS: "800",
    });
    const bridge = shared;
    const created = (await nativeFetch(`${bridge.base}/session/create`, {
      method: "POST",
      headers: bridge.headers,
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);
    process.kill(
      Number(/^start:(\d+)$/m.exec(await fs.readFile(lifecycleFile, "utf8"))?.[1]),
      "SIGKILL",
    );
    await waitFor(
      async () =>
        nativeFetch(`${bridge.base}/session/${created.id}/status`, {
          headers: bridge.headers,
        }).then((response) => response.json()) as Promise<{ status: string }>,
      (session) => session.status === "error",
    );

    const firstAttach = nativeFetch(`${bridge.base}/session/${created.id}/attach`, {
      method: "POST",
      headers: bridge.headers,
      body: "{}",
    });
    // The fake only records `load:` after the replacement child has been
    // assigned. Requests started after this point exercise the dangerous
    // child-present/load-incomplete interval, not merely concurrent spawning.
    await waitFor(
      () => fs.readFile(lifecycleFile, "utf8").catch(() => ""),
      (contents) => (contents.match(/^load:/gm)?.length ?? 0) === 1,
    );
    const secondAttach = nativeFetch(`${bridge.base}/session/${created.id}/attach`, {
      method: "POST",
      headers: bridge.headers,
      body: "{}",
    });
    const prompt = nativeFetch(`${bridge.base}/session/${created.id}/prompt`, {
      method: "POST",
      headers: bridge.headers,
      body: JSON.stringify({ prompt: "DIRECT:after load", requestId: "after-load-1" }),
    });
    const settlesWithin = (pending: Promise<Response>, milliseconds: number) =>
      Promise.race([
        pending.then(
          () => true,
          () => true,
        ),
        Bun.sleep(milliseconds).then(() => false),
      ]);
    expect(await settlesWithin(secondAttach, 150)).toBe(false);
    expect(await settlesWithin(prompt, 150)).toBe(false);
    expect(await fs.readFile(counterFile, "utf8").catch(() => "")).toBe("");

    expect((await firstAttach).status).toBe(200);
    expect((await secondAttach).status).toBe(200);
    expect((await prompt).status).toBe(202);
    await waitFor(
      () => fs.readFile(counterFile, "utf8").catch(() => ""),
      (contents) => contents.trim() === "prompt",
    );
    expect((await fs.readFile(lifecycleFile, "utf8")).match(/^load:/gm)).toHaveLength(1);
  });

  /**
   * Starts a session whose fake agent holds every composer RPC until the test
   * creates `release`, and logs each one it receives to `requests`. A race
   * between a patch and another request then always overlaps: two loopback
   * requests sent together are not guaranteed to, so the patch could finish
   * before the bridge even reads the other one.
   */
  async function startHeldConfigSession(name: string) {
    const directory = await temporaryDirectory();
    const requestFile = resolve(directory, `${name}-config-requests.log`);
    const releaseFile = resolve(directory, `${name}-release-config`);
    const promptFile = resolve(directory, `${name}-prompts.log`);
    await shared.agentEnv({
      FAKE_ACP_CONFIG_REQUEST_FILE: requestFile,
      FAKE_ACP_HOLD_CONFIG_FILE: releaseFile,
      FAKE_ACP_COUNTER_FILE: promptFile,
    });
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    const session = `${base}/session/${created.id}`;
    const readLog = (file: string) => fs.readFile(file, "utf8").catch(() => "");
    return {
      session,
      headers,
      patch: (body: { modelId?: string; reasoningId?: string }) =>
        nativeFetch(`${session}/config`, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
      prompt: (requestId: string) =>
        nativeFetch(`${session}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "hello", requestId }),
        }),
      composer: async () =>
        (await nativeFetch(`${session}/config`, { headers }).then((response) =>
          response.json(),
        )) as { selectedModelId?: string; selectedReasoningId?: string },
      configRequests: async () =>
        (await readLog(requestFile)).split("\n").filter((line) => line.length > 0),
      // Resolves once the agent holds exactly one composer RPC, which proves
      // the bridge has claimed the session and is awaiting the agent.
      whenConfigHeld: () =>
        waitFor(
          () => readLog(requestFile),
          (contents) => contents.split("\n").filter((line) => line.length > 0).length === 1,
        ),
      prompts: () => readLog(promptFile),
      releaseConfig: () => fs.writeFile(releaseFile, "release\n"),
    };
  }

  test("rejects a second composer patch that races one already applying", async () => {
    const bridge = await startHeldConfigSession("patch-race");
    const before = await bridge.composer();
    expect(before.selectedModelId).toBe("composer-2.5");
    expect(before.selectedReasoningId).toBe("medium");

    // `applyComposerPatch` yields on every RPC. Without a claim taken before
    // the first await, both patches plan against the same stale sessionConfig
    // and the loser silently overwrites the winner's result.
    const first = bridge.patch({ modelId: "gpt-5.5" });
    await bridge.whenConfigHeld();
    const second = await bridge.patch({ reasoningId: "high" });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "Session is already running" });
    // The refused patch never reached the agent.
    const held = await bridge.configRequests();
    expect(held).toHaveLength(1);
    expect(held[0]).toContain('"gpt-5.5"');
    expect(await bridge.composer()).toEqual(before);

    await bridge.releaseConfig();
    const applied = await first;
    expect(applied.status).toBe(200);
    expect(await applied.json()).toMatchObject({
      selectedModelId: "gpt-5.5",
      selectedReasoningId: "medium",
    });
    expect(await bridge.composer()).toMatchObject({
      selectedModelId: "gpt-5.5",
      selectedReasoningId: "medium",
    });
    expect(await bridge.configRequests()).toEqual(held);
  });

  test("rejects a prompt that races an in-flight composer patch", async () => {
    const bridge = await startHeldConfigSession("patch-then-prompt");

    const config = bridge.patch({ modelId: "gpt-5.5" });
    await bridge.whenConfigHeld();
    // A composer patch and a turn would otherwise interleave their RPCs on one
    // agent, so the prompt is refused while the patch holds the session.
    const prompt = await bridge.prompt("race-1");
    expect(prompt.status).toBe(409);
    expect(await prompt.json()).toEqual({ error: "Session is already running" });
    expect(await bridge.prompts()).toBe("");

    await bridge.releaseConfig();
    expect((await config).status).toBe(200);
    expect((await bridge.composer()).selectedModelId).toBe("gpt-5.5");

    // The refused turn was never journaled, so the same requestId is a fresh
    // turn now: not a duplicate, and not one still "preparing".
    const retried = await bridge.prompt("race-1");
    expect(retried.status).toBe(202);
    expect(await retried.json()).toEqual({ accepted: true });
    await waitFor(bridge.prompts, (contents) => contents.trim() === "prompt");
  });

  test("rejects a composer patch that races a running turn", async () => {
    const directory = await temporaryDirectory();
    const requestFile = resolve(directory, "turn-then-patch-config-requests.log");
    const holdTurnFile = resolve(directory, "release-turn");
    await shared.agentEnv({
      FAKE_ACP_CONFIG_REQUEST_FILE: requestFile,
      FAKE_ACP_HOLD_TURN_FILE: holdTurnFile,
    });
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    const session = `${base}/session/${created.id}`;
    const patch = () =>
      nativeFetch(`${session}/config`, {
        method: "POST",
        headers,
        body: JSON.stringify({ modelId: "gpt-5.5" }),
      });
    const sessionStatus = async () =>
      (
        (await nativeFetch(session, { headers }).then((response) => response.json())) as {
          status: string;
        }
      ).status;
    const selectedModelId = async () =>
      (
        (await nativeFetch(`${session}/config`, { headers }).then((response) =>
          response.json(),
        )) as { selectedModelId?: string }
      ).selectedModelId;
    const before = await selectedModelId();
    expect(before).not.toBe("gpt-5.5");

    expect(
      (
        await nativeFetch(`${session}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "CURSORTASKHELD: run", requestId: "turn-held-1" }),
        })
      ).status,
    ).toBe(202);
    await waitFor(sessionStatus, (value) => value === "running");

    const refused = await patch();
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "Session is already running" });
    expect(await fs.readFile(requestFile, "utf8").catch(() => "")).toBe("");
    expect(await selectedModelId()).toBe(before);
    // The turn is still the one holding the session.
    expect(await sessionStatus()).toBe("running");

    await fs.writeFile(holdTurnFile, "release\n");
    await waitFor(sessionStatus, (value) => value === "idle");
    const applied = await patch();
    expect(applied.status).toBe(200);
    expect(await selectedModelId()).toBe("gpt-5.5");
    expect(await fs.readFile(requestFile, "utf8")).toContain("gpt-5.5");
  });

  test("fails an oversized structured turn rather than parsing a cut answer", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "OVERSIZED",
        requestId: "oversized-structured-1",
        outputSchema: { type: "object" },
      }),
    });
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string; error?: string; messages: Array<{ content: string }> }>,
      (value) => value.status === "error",
    );
    expect(session.error).toContain("transcript limit");
    expect(Buffer.byteLength(JSON.stringify(session.messages))).toBeLessThan(8 * 1024 * 1024);
  });

  test("uses only the current turn when parsing structured output", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    const prompt = async (text: string, requestId: string) => {
      await nativeFetch(`${base}/session/${created.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: `DIRECT:${text}`,
          requestId,
          outputSchema: { type: "object" },
        }),
      });
      await waitFor(
        async () =>
          nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
            response.json(),
          ) as Promise<{ status: string }>,
        (session) => session.status === "idle",
      );
    };
    await prompt('{"turn":1}', "turn-1");
    await prompt("not-json", "turn-2");
    const result = (await nativeFetch(
      `${base}/session/${created.id}/structured-output?requestId=turn-2`,
      { headers },
    ).then((response) => response.json())) as {
      structuredOutput: { ok: boolean; error?: { code?: string } };
    };
    expect(result.structuredOutput).toMatchObject({
      ok: false,
      error: { code: "malformed_output" },
    });
  });

  test("answers Grok's use_tool permission for an Orkestrator tool without a person", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "GROK_USE_TOOL orkestrator__check_inbox",
        requestId: "use-tool-1",
      }),
    });
    // The request names only `use_tool`; the recorded call names the tool.
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string; messages: Array<{ content: string }> }>,
      (value) => value.status === "idle",
    );
    expect(session.messages.at(-1)?.content).toBe("approved:once");
  });

  test("answers the agent's own permission requests under an auto-approve policy", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        policy: {
          id: "interactive-host",
          sandbox: "none",
          approvals: "auto-approve",
          projectResources: false,
          networkAccess: "full",
        },
      }),
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "needs permission", requestId: "auto-approve-1" }),
    });
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string; messages: Array<{ content: string }> }>,
      (value) => value.status === "idle",
    );
    expect(session.messages.at(-1)?.content).toBe("approved:once");
  });

  test("holds use_tool for any other tool, reports waiting, and denies with the reject option", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        prompt: "GROK_USE_TOOL orkestrator__create_ticket",
        requestId: "use-tool-2",
      }),
    });
    const parked = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: Array<{ id: string; title: string }> }>,
      (value) => value.approvals.length === 1,
    );
    expect(parked.approvals[0]?.title).toBe("orkestrator__create_ticket");
    const activity = () =>
      nativeFetch(`${base}/session/${created.id}/activity`, { headers }).then((response) =>
        activityBody(response),
      ) as Promise<{ activity: string }>;
    expect(await activity()).toEqual({ activity: "waiting" });

    await nativeFetch(`${base}/session/${created.id}/approvals/${parked.approvals[0]!.id}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision: "deny" }),
    });
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string; messages: Array<{ content: string }> }>,
      (value) => value.status === "idle",
    );
    expect(session.messages.at(-1)?.content).toBe("approved:deny");
    expect(await activity()).toEqual({ activity: "idle" });
  });

  test("records why a turn the agent cut short did not complete", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    const turn = async (prompt: string, requestId: string) => {
      await nativeFetch(`${base}/session/${created.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt, requestId }),
      });
      return waitFor(
        () =>
          nativeFetch(`${base}/session/${created.id}/dispatch?requestId=${requestId}`, {
            headers,
          }).then((response) => response.json()) as Promise<{
            turn?: { state: string; error?: string };
          }>,
        (value) => value.turn !== undefined,
      );
    };
    // An agent that cancels a turn nobody stopped has abandoned it.
    expect((await turn("STOP:cancelled", "stop-1")).turn).toEqual({
      state: "completed",
      error: expect.stringMatching(/ cancelled the turn$/),
    });
    for (const [stopReason, requestId] of [
      ["refusal", "stop-2"],
      ["max_tokens", "stop-3"],
      ["max_turn_requests", "stop-4"],
    ]) {
      expect((await turn(`STOP:${stopReason}`, requestId!)).turn?.error).toMatch(
        new RegExp(` stopped the turn early \\(${stopReason}\\)$`),
      );
    }
    expect((await turn("STOP:end_turn", "stop-5")).turn).toEqual({ state: "completed" });
  });

  test("a turn the user cancelled is not recorded as a failure", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "needs permission", requestId: "user-cancel-1" }),
    });
    await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: unknown[] }>,
      (value) => value.approvals.length === 1,
    );
    await nativeFetch(`${base}/session/${created.id}/cancel`, { method: "POST", headers });
    const answer = await waitFor(
      () =>
        nativeFetch(`${base}/session/${created.id}/dispatch?requestId=user-cancel-1`, {
          headers,
        }).then((response) => response.json()) as Promise<{ turn?: unknown }>,
      (value) => value.turn !== undefined,
    );
    expect(answer.turn).toEqual({ state: "completed" });
  });

  test("denies pending permission when cancelled", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "needs permission", requestId: "cancel-1" }),
    });
    await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: unknown[] }>,
      (value) => value.approvals.length === 1,
    );
    await nativeFetch(`${base}/session/${created.id}/cancel`, { method: "POST", headers });
    const approvals = (await nativeFetch(`${base}/session/${created.id}/approvals`, {
      headers,
    }).then((response) => response.json())) as { approvals: unknown[] };
    expect(approvals.approvals).toEqual([]);
  });

  test("rejects a concurrent second turn that carries a different requestId", async () => {
    const directory = await temporaryDirectory();
    const counterFile = resolve(directory, "distinct-prompts.log");
    await shared.agentEnv({ FAKE_ACP_COUNTER_FILE: counterFile });
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);

    // The first prompt parks on a permission, so the turn is still running.
    const [first, second] = await Promise.all([
      nativeFetch(`${base}/session/${created.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "needs permission", requestId: "turn-a" }),
      }),
      nativeFetch(`${base}/session/${created.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({ prompt: "needs permission too", requestId: "turn-b" }),
      }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([202, 409]);
    await waitFor(
      () => fs.readFile(counterFile, "utf8").catch(() => ""),
      (contents) => contents.trim() === "prompt",
    );
  });

  test("keeps live approvals when a superseded agent process exits", async () => {
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "needs permission", requestId: "approval-live-1" }),
    });
    const parked = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: Array<{ id: string; expiresAt: number; requestedAt: number }> }>,
      (value) => value.approvals.length === 1,
    );
    const approval = parked.approvals[0]!;
    // Approvals carry a bounded lifetime; nothing may park indefinitely.
    expect(approval.expiresAt - approval.requestedAt).toBe(5 * 60_000);

    // The approval belongs to the attached child and must outlive unrelated
    // churn, staying answerable rather than being silently dropped.
    await Bun.sleep(100);
    const stillParked = (await nativeFetch(`${base}/session/${created.id}/approvals`, {
      headers,
    }).then((response) => response.json())) as { approvals: unknown[] };
    expect(stillParked.approvals).toHaveLength(1);
    const resolved = await nativeFetch(`${base}/session/${created.id}/approvals/${approval.id}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ decision: "deny" }),
    });
    expect(resolved.ok).toBe(true);
    const session = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string; messages: Array<{ content: string }> }>,
      (value) => value.status === "idle",
    );
    expect(session.messages.at(-1)?.content).toBe("approved:deny");
  });

  test("drops approvals when the agent that parked them dies", async () => {
    const directory = await temporaryDirectory();
    const lifecycleFile = resolve(directory, "approval-death.log");
    await shared.agentEnv({ FAKE_ACP_LIFECYCLE_FILE: lifecycleFile });
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    shared.track(created.id);
    await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "needs permission", requestId: "approval-death-1" }),
    });
    await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: unknown[] }>,
      (value) => value.approvals.length === 1,
    );

    process.kill(
      Number(/^start:(\d+)$/m.exec(await fs.readFile(lifecycleFile, "utf8"))?.[1]),
      "SIGKILL",
    );
    const cleared = await waitFor(
      async () =>
        nativeFetch(`${base}/session/${created.id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: unknown[] }>,
      (value) => value.approvals.length === 0,
    );
    expect(cleared.approvals).toEqual([]);
    const status = (await nativeFetch(`${base}/session/${created.id}/status`, { headers }).then(
      (response) => response.json(),
    )) as { status: string };
    expect(status.status).toBe("error");
    // The backend's turn-end bell reads the failure from the no-touch route.
    const activity = await nativeFetch(`${base}/session/${created.id}/activity`, { headers }).then(
      (response) => activityBody(response),
    );
    expect(activity).toEqual({ activity: "idle", turnFailed: true });
  });

  test("dispatches an image-only prompt and indexes every attachment part", async () => {
    const workspace = await temporaryDirectory();
    const blocksFile = resolve(workspace, "prompt-blocks.log");
    await fs.writeFile(resolve(workspace, "first.png"), ONE_PIXEL_PNG);
    await fs.writeFile(resolve(workspace, "second.png"), ONE_PIXEL_PNG);
    const { base, headers } = await spawnBridge({
      env: {
        CWD: workspace,
        FAKE_ACP_PROMPT_BLOCKS_FILE: blocksFile,
      },
    });
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };

    const dispatched = await nativeFetch(`${base}/session/${created.id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        // Attaching a picture with no message at all is a normal send, so an
        // empty prompt with attachments must not be refused as an empty turn.
        prompt: "",
        requestId: "image-only-1",
        attachments: [
          { type: "image", path: "first.png", filename: "first.png" },
          { type: "image", path: "second.png", filename: "second.png" },
        ],
      }),
    });
    expect(dispatched.status).toBe(202);
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "idle",
    );

    const blocks = JSON.parse((await fs.readFile(blocksFile, "utf8")).trim()) as Array<{
      type: string;
    }>;
    // No empty text block: an agent handed `{ type: "text", text: "" }` can read
    // it as an instruction, and both agents accept an image-only prompt.
    expect(blocks.map((block) => block.type)).toEqual(["image", "image"]);

    const user = await nativeFetch(`${base}/session/${created.id}`, { headers })
      .then((response) => response.json())
      .then((session) =>
        (
          session as {
            messages: Array<{
              role: string;
              content: string;
              parts: Array<Record<string, unknown>>;
            }>;
          }
        ).messages.find((message) => message.role === "user"),
      );
    expect(user?.content).toBe("");
    expect(user?.parts.map((part) => part.type)).toEqual(["file", "file"]);
    expect(user?.parts.map((part) => part.content)).toEqual(["first.png", "second.png"]);
    // Part ids stay one-based across the attachments so the second image cannot
    // reuse the id the text part would have taken.
    const messageId = user?.parts[0]?.sourceMessageId;
    expect(typeof messageId).toBe("string");
    expect(user?.parts.map((part) => part.sourcePartId)).toEqual([
      `${messageId}:1`,
      `${messageId}:2`,
    ]);
  });

  test("sends a text file as an embedded resource to an agent that advertises embeddedContext", async () => {
    // Grok advertises `promptCapabilities.embeddedContext`, so its capability
    // row offers file attachments; this is the path those sends take.
    const workspace = await temporaryDirectory();
    const blocksFile = resolve(workspace, "prompt-blocks.log");
    await fs.writeFile(resolve(workspace, "notes.txt"), "line one\nline two\n");
    await fs.writeFile(resolve(workspace, "blob.bin"), Buffer.from([0x41, 0x00, 0x42]));
    // An all-ASCII PDF: without the PDF check it would pass the text test.
    await fs.writeFile(resolve(workspace, "report.pdf"), "%PDF-1.4\n%%EOF\n");
    const { base, headers } = await spawnBridge({
      env: {
        CWD: workspace,
        FAKE_ACP_PROMPT_BLOCKS_FILE: blocksFile,
        FAKE_ACP_EMBEDDED_CONTEXT: "true",
      },
    });
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    const send = (requestId: string, path: string) =>
      nativeFetch(`${base}/session/${created.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: "DIRECT:summarise it",
          requestId,
          attachments: [{ type: "file", path, filename: path }],
        }),
      });

    const binary = await send("file-binary-1", "blob.bin");
    expect(binary.status).toBe(400);
    // No provider's allowlist names PDF yet (to-do 8368), so even an agent
    // that declares embeddedContext is never sent one.
    const pdf = await send("file-pdf-1", "report.pdf");
    expect(pdf.status).toBe(400);
    expect(await pdf.json()).toEqual({
      error: "PDF attachments are not supported for this agent",
    });

    const dispatched = await send("file-text-1", "notes.txt");
    expect(dispatched.status).toBe(202);
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "idle",
    );

    const lines = (await fs.readFile(blocksFile, "utf8")).trim().split("\n");
    // The refused binary and PDF never reached the agent.
    expect(lines).toHaveLength(1);
    const blocks = JSON.parse(lines[0]!) as Array<Record<string, unknown>>;
    expect(blocks).toEqual([
      { type: "text", text: "DIRECT:summarise it" },
      {
        type: "resource",
        resource: {
          uri: pathToFileURL(resolve(workspace, "notes.txt")).href,
          mimeType: "text/plain",
          text: "line one\nline two\n",
        },
      },
    ]);
  });

  test.each([true, false])(
    "uses the receiving child's embeddedContext=%s after a probe advertises the opposite",
    async (embeddedContext) => {
      const workspace = await temporaryDirectory();
      const pdfPath = resolve(workspace, "report.pdf");
      const pdfBytes = Buffer.from("%PDF-1.4\n%\x00\xff\n%%EOF\n", "latin1");
      const agentEnvFile = resolve(workspace, "agent-env.json");
      const blocksFile = resolve(workspace, "prompt-blocks.log");
      const setChildCapabilities = (supported: boolean) =>
        fs.writeFile(
          agentEnvFile,
          JSON.stringify({ FAKE_ACP_EMBEDDED_CONTEXT: String(supported) }),
        );
      await fs.writeFile(pdfPath, pdfBytes);
      await setChildCapabilities(embeddedContext);

      const { base, headers } = await spawnBridge(
        {
          env: {
            CWD: workspace,
            FAKE_ACP_ENV_FILE: agentEnvFile,
            FAKE_ACP_PROMPT_BLOCKS_FILE: blocksFile,
          },
        },
        {
          spawnChild: (env) =>
            spawn(
              process.execPath,
              [
                "--preload",
                resolve(here, "testing/allow-fixture-pdf.ts"),
                resolve(here, "index.ts"),
              ],
              { cwd: resolve(here, "../../.."), env, stdio: ["pipe", "pipe", "pipe"] },
            ),
        },
      );
      const created = await nativeFetch(`${base}/session/create`, { method: "POST", headers });
      expect(created.status).toBe(201);
      const { id } = (await created.json()) as { id: string };

      // Listing initializes a separate child. The session still has its original child.
      await setChildCapabilities(!embeddedContext);
      const listed = await nativeFetch(`${base}/session/list`, { headers });
      expect(listed.status).toBe(200);
      await listed.json();

      const prompt = "DIRECT:summarise it";
      const sent = await nativeFetch(`${base}/session/${id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt,
          requestId: "pdf-capability",
          attachments: [{ type: "file", path: "report.pdf", filename: "report.pdf" }],
        }),
      });
      if (!embeddedContext) {
        expect(sent.status).toBe(400);
        expect(await sent.json()).toEqual({
          error: "acp-fixture does not advertise ACP embedded-context support",
        });
        await expect(fs.access(blocksFile)).rejects.toMatchObject({ code: "ENOENT" });
        return;
      }

      expect(sent.status).toBe(202);
      await waitFor(
        () =>
          nativeFetch(`${base}/session/${id}`, { headers }).then((response) =>
            response.json(),
          ) as Promise<{ status: string }>,
        (session) => session.status === "idle",
      );
      const lines = (await fs.readFile(blocksFile, "utf8")).trim().split("\n");
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0]!)).toEqual([
        { type: "text", text: prompt },
        {
          type: "resource",
          resource: {
            uri: pathToFileURL(pdfPath).href,
            mimeType: "application/pdf",
            blob: pdfBytes.toString("base64"),
          },
        },
      ]);
    },
  );

  test("refuses attachments the bridge cannot safely read and leaves the turn dispatchable", async () => {
    const workspace = await temporaryDirectory();
    const outside = await temporaryDirectory();
    const blocksFile = resolve(workspace, "prompt-blocks.log");
    await fs.writeFile(resolve(outside, "secret.png"), ONE_PIXEL_PNG);
    await fs.writeFile(resolve(workspace, "notes.txt"), "not an image");
    const { base, headers } = await spawnBridge({
      env: {
        CWD: workspace,
        FAKE_ACP_PROMPT_BLOCKS_FILE: blocksFile,
      },
    });
    const created = (await nativeFetch(`${base}/session/create`, { method: "POST", headers }).then(
      (response) => response.json(),
    )) as { id: string };
    const send = (attachment: unknown) =>
      nativeFetch(`${base}/session/${created.id}/prompt`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          prompt: "DIRECT:describe it",
          requestId: "rejected-1",
          attachments: [attachment],
        }),
      });

    const escaped = await send({ type: "image", path: resolve(outside, "secret.png") });
    expect(escaped.status).toBe(400);
    expect(await escaped.json()).toMatchObject({
      error: expect.stringContaining("workspace") as never,
    });

    const notAnImage = await send({ type: "image", path: "notes.txt" });
    expect(notAnImage.status).toBe(400);

    const notAnAttachment = await send({ type: "file", path: "notes.txt" });
    expect(notAnAttachment.status).toBe(400);

    // A rejected attachment never started a turn, so the same requestId must
    // still be dispatchable rather than parked as an accepted prompt.
    await fs.writeFile(resolve(workspace, "ok.png"), ONE_PIXEL_PNG);
    const accepted = await send({ type: "image", path: "ok.png" });
    expect(accepted.status).toBe(202);
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "idle",
    );
    expect((await fs.readFile(blocksFile, "utf8")).trim().split("\n")).toHaveLength(1);
  });

  test("refuses attach while a turn is running and leaves the child in place", async () => {
    const directory = await temporaryDirectory();
    const lifecycleFile = resolve(directory, "attach-busy-lifecycle.log");
    const holdTurnFile = resolve(directory, "release-turn");
    await shared.agentEnv({
      FAKE_ACP_LIFECYCLE_FILE: lifecycleFile,
      FAKE_ACP_HOLD_TURN_FILE: holdTurnFile,
    });
    const { base, headers } = shared;
    const created = (await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
    }).then((response) => response.json())) as { id: string };
    shared.track(created.id);
    const startsBefore = (await fs.readFile(lifecycleFile, "utf8")).match(/^start:/gm)?.length ?? 0;

    expect(
      (
        await nativeFetch(`${base}/session/${created.id}/prompt`, {
          method: "POST",
          headers,
          body: JSON.stringify({ prompt: "CURSORTASKHELD: run", requestId: "held-1" }),
        })
      ).status,
    ).toBe(202);
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "running",
    );

    const attach = await nativeFetch(`${base}/session/${created.id}/attach`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "token-b" },
      }),
    });
    expect(attach.status).toBe(409);
    expect(await attach.json()).toEqual({ error: "Session is already running" });
    expect((await fs.readFile(lifecycleFile, "utf8")).match(/^start:/gm)?.length ?? 0).toBe(
      startsBefore,
    );

    await fs.writeFile(holdTurnFile, "release\n");
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${created.id}`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ status: string }>,
      (session) => session.status === "idle",
    );
    expect(
      (
        await nativeFetch(`${base}/session/${created.id}/attach`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "token-b" },
          }),
        })
      ).status,
    ).toBe(200);
  });
});

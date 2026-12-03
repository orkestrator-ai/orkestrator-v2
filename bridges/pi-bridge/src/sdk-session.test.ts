/**
 * Real Pi SDK sessions over a scripted model stream.
 *
 * The SDK, its agent loop, its tool hooks and its JSONL session files are all
 * real; only the model's stream is substituted, so no provider request or
 * paid inference is made. These pin SDK behaviour the bridge relies on but
 * cannot observe from a fake `AgentSession`.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piCompletionChunk, piProviderConfig } from "../../../scripts/pi-fake-model-shared";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { NATIVE_AGENT_LOST_WRITE_ADVISORY } from "@orkestrator/protocol/native-agent-lost-writes";

// `config.ts` reads its environment once, at import; see `http.test.ts`.
process.env.PORT = "0";
process.env.HOSTNAME = "127.0.0.1";
process.env.PI_BRIDGE_TOKEN = "test-token";
process.env.PI_BRIDGE_LIBRARY_ONLY = "1";
delete process.env.PI_BRIDGE_STATE_DIR;

const { server, start, shutdown } = await import("./server.js");
const { authToken: TOKEN } = await import("./config.js");
const { closeSession, detachSession, setAgentSessionTestHooks } =
  await import("./agent-session.js");
const { refreshModels } = await import("./models.js");
const { setModelRuntimeFactoryForTests } = await import("./runtime.js");
const { sessions, clientSessionKeys } = await import("./state.js");
const { setPiMcpTransportForTests } = await import("./mcp.js");
const { resolveApproval } = await import("./interactions.js");
const { nativeFetch } = await import("./testing/native-fetch.js");
const { ModelRuntime, SessionManager } = await import("./pi-sdk.js");
const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");

type SessionState = NonNullable<ReturnType<typeof sessions.get>>;
type Content = AssistantMessage["content"];

let origin: string;

beforeAll(async () => {
  await start(0);
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await shutdown();
});

function call(path: string, init: RequestInit = {}): Promise<Response> {
  return nativeFetch(`${origin}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${TOKEN}` },
  });
}

async function waitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the expected condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const ASK: NativeAgentExecutionPolicy = {
  id: "interactive-host",
  sandbox: "provider",
  approvals: "ask",
  projectResources: false,
  networkAccess: "full",
};

/**
 * Run `body` against one real SDK session in an isolated agent and session
 * directory. `respond` scripts the model: each call returns the next
 * response's content, and a response with a tool call asks for another.
 */
async function withSdkSession(
  options: {
    clientSessionKey: string;
    policy?: NativeAgentExecutionPolicy;
    mcpTools?: string[];
    loopback?: string;
    /** Raw `models.json` text written before the runtime reads it. */
    modelsJson?: string;
  },
  body: (context: {
    state: SessionState;
    script: (responses: Content[]) => void;
    prompt: (text: string) => Promise<void>;
    reattach: () => Promise<void>;
  }) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), "pi-sdk-session-"));
  const previousAgentDir = process.env.PI_AGENT_DIR;
  const previousSessionDir = process.env.PI_SESSION_DIR;
  process.env.PI_AGENT_DIR = directory;
  process.env.PI_SESSION_DIR = directory;
  let state: SessionState | undefined;
  let responses: Content[] = [];
  setAgentSessionTestHooks(undefined);
  try {
    if (options.loopback) {
      await writeFile(
        join(directory, "models.json"),
        JSON.stringify(
          piProviderConfig({
            provider: "audit-loopback",
            providerName: "Audit loopback",
            baseUrl: options.loopback,
            apiKey: "fixture-only-not-a-key",
            model: "audit-fixture",
            modelName: "Audit fixture",
          }),
        ),
      );
    }
    if (options.modelsJson !== undefined) {
      await writeFile(join(directory, "models.json"), options.modelsJson);
    }
    const runtime = await ModelRuntime.create({
      authPath: join(directory, "auth.json"),
      modelsPath: join(directory, "models.json"),
      allowModelNetwork: false,
    });
    await runtime.setRuntimeApiKey("anthropic", "test-only-no-provider-requests");
    setModelRuntimeFactoryForTests(async () => runtime);
    refreshModels();
    if (options.mcpTools) {
      const mcpTools = options.mcpTools;
      setPiMcpTransportForTests({
        connect: async () => ({
          tools: mcpTools.map((name) => ({ name, inputSchema: { type: "object" } })),
          call: async () => ({ content: [{ type: "text", text: "ok" }] }),
          close: async () => {},
        }),
      });
    }
    const created = await call("/session/create", {
      method: "POST",
      body: JSON.stringify({
        clientSessionKey: options.clientSessionKey,
        ...(options.loopback ? { model: "audit-loopback/audit-fixture" } : {}),
        ...(options.policy ? { policy: options.policy } : {}),
        ...(options.mcpTools
          ? { agentMcp: { url: "http://127.0.0.1:4567/mcp", token: "sdk-session-token" } }
          : {}),
      }),
    });
    expect(created.status).toBe(201);
    const current = sessions.get(((await created.json()) as { sessionId: string }).sessionId)!;
    state = current;
    const attach = async () => {
      const attached = await call(`/session/${current.id}/attach`, { method: "POST", body: "{}" });
      expect(attached.status).toBe(200);
      if (options.loopback) return;
      current.session!.agent.streamFunction = (model) => {
        const content = responses.shift() ?? [{ type: "text", text: "Finished." }];
        const toolUse = content.some((block) => block.type === "toolCall");
        const message: AssistantMessage = {
          role: "assistant",
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          stopReason: toolUse ? "toolUse" : "stop",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content,
        };
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: toolUse ? "toolUse" : "stop", message });
        stream.end(message);
        return stream;
      };
    };
    await attach();
    await body({
      state: current,
      script: (next) => {
        responses = [...next];
      },
      prompt: async (text) => {
        const prompted = await call(`/session/${current.id}/prompt`, {
          method: "POST",
          body: JSON.stringify({ prompt: text }),
        });
        expect(prompted.status).toBe(202);
      },
      reattach: async () => {
        await detachSession(current);
        await attach();
      },
    });
  } finally {
    if (state) {
      await closeSession(state);
      sessions.delete(state.id);
      if (state.clientSessionKey) clientSessionKeys.delete(state.clientSessionKey);
    }
    setPiMcpTransportForTests();
    setAgentSessionTestHooks(undefined);
    setModelRuntimeFactoryForTests();
    refreshModels();
    if (previousAgentDir === undefined) delete process.env.PI_AGENT_DIR;
    else process.env.PI_AGENT_DIR = previousAgentDir;
    if (previousSessionDir === undefined) delete process.env.PI_SESSION_DIR;
    else process.env.PI_SESSION_DIR = previousSessionDir;
    await rm(directory, { recursive: true, force: true });
  }
}

function toolPart(state: SessionState, toolCallId: string) {
  for (const message of state.messages) {
    for (const part of message.parts) {
      if (part.type === "tool-invocation" && part.toolUseId === toolCallId) return part;
    }
  }
  return undefined;
}

describe("malformed tool arguments (Pi 1.3+)", () => {
  test("fail before the approval gate, so an asking session never parks them", async () => {
    await withSdkSession({ clientSessionKey: "sdk-malformed", policy: ASK }, async (context) => {
      const { state } = context;
      const malformed: ToolCall = {
        type: "toolCall",
        id: "malformed-call",
        name: "bash",
        arguments: {},
        argumentsError: 'Unterminated string\n\nReceived arguments:\n{"command": "ls',
      };
      const valid: ToolCall = {
        type: "toolCall",
        id: "valid-call",
        name: "bash",
        arguments: { command: "make release" },
      };
      context.script([[malformed, valid]]);
      const parked: string[] = [];
      await context.prompt("Run it.");
      // The well-formed call proves the gate is on; the malformed one never
      // reaches it, because Pi fails it while validating its arguments.
      await waitFor(() => state.approvals.size > 0);
      for (const approval of state.approvals.values()) parked.push(approval.toolCallId);
      expect(parked).toEqual(["valid-call"]);
      resolveApproval(state, [...state.approvals.keys()][0]!, "deny", "not now");
      await state.session!.agent.waitForIdle();

      const part = toolPart(state, "malformed-call");
      expect(part).toMatchObject({ toolName: "bash", toolState: "failure" });
      // The model's own text reaches the card through the shared error field.
      expect(part?.toolError).toContain('Invalid arguments for tool "bash"');
      expect(part?.toolError).toContain('{"command": "ls');
      expect(part?.toolArgs).toBeUndefined();
      // Pi never ran it, so there is no execution time to report.
      expect(part?.toolDurationMs).toBeUndefined();
    });
  });
});

describe("resumed tool loadout (Pi 1.3+)", () => {
  test("an MCP tool added after the session was saved is active once it reattaches", async () => {
    const tools = ["check_inbox"];
    await withSdkSession(
      { clientSessionKey: "sdk-loadout", mcpTools: tools },
      async ({ state, prompt, reattach }) => {
        await prompt("Hello.");
        await state.session!.agent.waitForIdle();
        expect(state.session!.getActiveToolNames()).toContain("check_inbox");
        expect(state.session!.getActiveToolNames()).not.toContain("send_message");

        // A tool the saved transcript never mentioned: Pi activates it on
        // resume like a newly registered tool rather than restoring it off.
        tools.push("send_message");
        const sessionFile = state.sessionFile!;
        // The saved transcript records a loadout, so the reattach restores
        // from it rather than keeping whatever is registered.
        expect(await readFile(sessionFile, "utf8")).toContain('"toolsAdded"');
        await reattach();
        expect(state.sessionFile).toBe(sessionFile);
        expect(state.session!.getActiveToolNames()).toEqual(
          expect.arrayContaining(["check_inbox", "send_message"]),
        );
      },
    );
  });
});

describe("GitHub credential withholding (item 209)", () => {
  const graphPolicy = (extendedDeny: string[]): NativeAgentExecutionPolicy => ({
    id: "pipeline",
    sandbox: "none",
    approvals: "auto-approve",
    projectResources: false,
    networkAccess: "full",
    capabilityPolicy: {
      deny: [],
      ...(extendedDeny.length > 0 ? { extendedDeny: extendedDeny as never } : {}),
    },
  });

  async function envSeenByBash(clientSessionKey: string, policy: NativeAgentExecutionPolicy) {
    let output = "";
    await withSdkSession({ clientSessionKey, policy }, async ({ state, script, prompt }) => {
      const env: ToolCall = {
        type: "toolCall",
        id: `${clientSessionKey}-env`,
        name: "bash",
        arguments: { command: "env" },
      };
      script([[env]]);
      await prompt("Print the environment.");
      await waitFor(() => toolPart(state, env.id)?.toolState === "success");
      await state.session!.agent.waitForIdle();
      // The session's bash is the replacement only when it withholds.
      expect(state.session!.getActiveToolNames()).toContain("bash");
      output = String(toolPart(state, env.id)?.toolOutput ?? "");
    });
    return output;
  }

  test("a graph session's bash runs without the credential; an ordinary session's keeps it", async () => {
    const previous = process.env.GH_TOKEN;
    process.env.GH_TOKEN = "gho_pi_sdk_probe";
    try {
      const withheld = await envSeenByBash("sdk-gh-withheld", graphPolicy(["github.write"]));
      expect(withheld).not.toContain("gho_pi_sdk_probe");
      expect(withheld).toContain("GH_CONFIG_DIR=");
      expect(withheld).toContain("GIT_CONFIG_KEY_0=credential.helper");

      const ordinary = await envSeenByBash("sdk-gh-ordinary", graphPolicy([]));
      expect(ordinary).toContain("GH_TOKEN=gho_pi_sdk_probe");
    } finally {
      if (previous === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = previous;
    }
  });
});

describe("a session-file write Pi could not make (Pi 1.5)", () => {
  test("Pi's append goes through the `_persist` the bridge watches", () => {
    // `watchSessionFileWrites` wraps it; a release that renamed it would leave
    // lost writes silent again.
    expect(typeof SessionManager.prototype._persist).toBe("function");
  });

  test("raises the shared advisory once, after the entry Pi rolled back", async () => {
    await withSdkSession({ clientSessionKey: "sdk-lost-write" }, async ({ state, prompt }) => {
      await prompt("Hello.");
      await state.session!.agent.waitForIdle();
      await waitFor(() => state.status === "idle");
      // A real file-system failure on Pi's next append, whoever runs the test
      // (a read-only mode would not stop root): the file's path is now a
      // directory, so `appendFileSync` throws EISDIR.
      const sessionFile = state.sessionFile!;
      await rm(sessionFile);
      await mkdir(sessionFile);
      try {
        await prompt("Second.");
        await waitFor(() => state.status !== "running" && !state.dispatching);
        // Pi took the prompt back out of the session it would resume.
        const saved = state.session!.sessionManager.getEntries();
        expect(
          saved.some(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "user" &&
              JSON.stringify(entry.message.content).includes("Second."),
          ),
        ).toBe(false);

        const advisories = () =>
          state.messages.filter((message) =>
            message.parts.some(
              (part) => part.type === "status" && part.content === NATIVE_AGENT_LOST_WRITE_ADVISORY,
            ),
          );
        expect(advisories()).toHaveLength(1);
        // The shared shape: an assistant row whose status line is all of it.
        expect(advisories()[0]).toMatchObject({ role: "assistant", content: "" });
        expect(advisories()[0]!.parts).toEqual([
          expect.objectContaining({
            type: "status",
            severity: "warning",
            content: NATIVE_AGENT_LOST_WRITE_ADVISORY,
          }),
        ]);
        // Its own row, right after the prompt whose entry was lost.
        const index = state.messages.indexOf(advisories()[0]!);
        expect(state.messages[index - 1]?.content).toBe("Second.");
        expect(state.lostWriteNoticed).toBe(true);
        // The run still fails as Pi reports it; the advisory adds, never replaces.
        expect(state.status).toBe("error");

        // A later failed write in the same session adds nothing.
        await prompt("Third.");
        await waitFor(() => state.status !== "running" && !state.dispatching);
        expect(advisories()).toHaveLength(1);
      } finally {
        await rm(sessionFile, { recursive: true, force: true });
      }
    });
  });
});

test("a real Pi session completes through a loopback provider without a login", async () => {
  const requests: { url: string | undefined; method: string | undefined }[] = [];
  const model = "audit-fixture";
  const previousPlatform = {
    fetch: globalThis.fetch,
    AbortController: globalThis.AbortController,
    AbortSignal: globalThis.AbortSignal,
    Response: globalThis.Response,
  };
  const nativePlatform = (globalThis as Record<symbol, unknown>)[
    Symbol.for("orkestrator.tests.native-web-platform")
  ] as typeof previousPlatform | undefined;
  if (nativePlatform) Object.assign(globalThis, nativePlatform);
  globalThis.fetch = nativeFetch;
  const endpoint = createServer((request, response) => {
    requests.push({ url: request.url, method: request.method });
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      piCompletionChunk(
        model,
        "audit",
        { role: "assistant", content: "Loopback verified." },
        null,
      ) +
        piCompletionChunk(model, "audit", {}, "stop", {
          prompt_tokens: 1,
          completion_tokens: 1,
          total_tokens: 2,
        }) +
        "data: [DONE]\n\n",
    );
  });
  await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
  const port = (endpoint.address() as AddressInfo).port;
  try {
    await withSdkSession(
      { clientSessionKey: "sdk-audit-loopback", loopback: `http://127.0.0.1:${port}/v1` },
      async ({ state, prompt }) => {
        await prompt("Verify the loopback provider.");
        await waitFor(() => state.status === "idle" && !state.dispatching);
        expect(JSON.stringify(state.messages)).toContain("Loopback verified.");
      },
    );
  } finally {
    Object.assign(globalThis, previousPlatform);
    endpoint.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      endpoint.close((error) => (error ? reject(error) : resolve())),
    );
  }
  expect(requests).toEqual([{ url: "/v1/chat/completions", method: "POST" }]);
});

describe("provider response headers (Pi 1.6.1 after_provider_response)", () => {
  /** Serve `respond` on a loopback provider for `body`, on the runtime's own fetch. */
  async function withLoopback(
    respond: Parameters<typeof createServer>[1],
    body: (baseUrl: string) => Promise<void>,
  ): Promise<void> {
    const previousPlatform = {
      fetch: globalThis.fetch,
      AbortController: globalThis.AbortController,
      AbortSignal: globalThis.AbortSignal,
      Response: globalThis.Response,
    };
    const nativePlatform = (globalThis as Record<symbol, unknown>)[
      Symbol.for("orkestrator.tests.native-web-platform")
    ] as typeof previousPlatform | undefined;
    if (nativePlatform) Object.assign(globalThis, nativePlatform);
    globalThis.fetch = nativeFetch;
    const endpoint = createServer(respond);
    await new Promise<void>((resolve) => endpoint.listen(0, "127.0.0.1", resolve));
    try {
      await body(`http://127.0.0.1:${(endpoint.address() as AddressInfo).port}/v1`);
    } finally {
      Object.assign(globalThis, previousPlatform);
      endpoint.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        endpoint.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }

  test("rate-limit headers become windows; a failed response's retry-after reaches the failure", async () => {
    let fail = false;
    const resetAt = "2099-01-01T00:00:00Z";
    await withLoopback(
      (_request, response) => {
        if (fail) {
          response.writeHead(400, {
            "content-type": "application/json",
            "retry-after": "30",
            "anthropic-ratelimit-requests-limit": "50",
            "anthropic-ratelimit-requests-remaining": "0",
            "anthropic-ratelimit-requests-reset": resetAt,
            "x-secret-echo": "never-copied",
          });
          response.end(
            JSON.stringify({ error: { message: "slow down", type: "invalid_request_error" } }),
          );
          return;
        }
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "x-ratelimit-limit-requests": "100",
          "x-ratelimit-remaining-requests": "75",
          "x-ratelimit-reset-requests": "6m0s",
        });
        response.end(
          piCompletionChunk(
            "audit-fixture",
            "audit",
            { role: "assistant", content: "Fine." },
            null,
          ) +
            piCompletionChunk("audit-fixture", "audit", {}, "stop") +
            "data: [DONE]\n\n",
        );
      },
      async (loopback) => {
        await withSdkSession(
          { clientSessionKey: "sdk-provider-limits", loopback },
          async ({ state, prompt }) => {
            await prompt("First.");
            await waitFor(() => state.status === "idle" && !state.dispatching);
            expect(state.rateLimits).toEqual([
              expect.objectContaining({
                label: "audit-loopback requests",
                limit: 100,
                remaining: 75,
                usedPercent: 25,
                resetsAt: expect.any(String),
              }),
            ]);

            fail = true;
            await prompt("Second.");
            await waitFor(() => state.status === "error" && !state.dispatching);
            const status = await (await call(`/session/${state.id}/status`)).json();
            // The shape the backend's `bridgeSessionErrorFields` reads.
            expect(status.failedTurn).toEqual({
              id: expect.stringMatching(/^pi:/),
              occurredAt: expect.any(String),
              retryAfterMs: 30_000,
            });
            expect(status.rateLimits).toContainEqual({
              label: "audit-loopback requests",
              limit: 50,
              remaining: 0,
              usedPercent: 100,
              resetsAt: new Date(resetAt).toISOString(),
              retryAfterMs: 30_000,
            });
            const failure = state.messages
              .flatMap((message) => message.parts)
              .find((part) => part.type === "status" && part.severity === "error");
            expect(failure).toMatchObject({ retryAfterMs: 30_000 });
            expect(JSON.stringify(status)).not.toContain("never-copied");
          },
        );
      },
    );
  });
});

describe("exact branch selection", () => {
  for (const kind of ["user", "custom"] as const) {
    test(`switching to a ${kind} leaf retains it in the SDK context and after reattach`, async () => {
      await withSdkSession(
        { clientSessionKey: `branch-leaf-${kind}` },
        async ({ state, reattach }) => {
          const session = state.session!;
          const manager = session.sessionManager;
          const root = manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
          const leaf =
            kind === "user"
              ? manager.appendMessage({ role: "user", content: "abandoned prompt", timestamp: 0 })
              : manager.appendCustomMessageEntry("test", "abandoned custom", true);
          manager.branch(root);
          session.refreshContext();
          const listed = await call(`/session/${state.id}/branches`);
          const list = await listed.json();
          expect(list.branches.some((branch: { entryId: string }) => branch.entryId === leaf)).toBe(
            true,
          );
          const switched = await call(`/session/${state.id}/branches/${leaf}`, { method: "POST" });
          expect(switched.status).toBe(200);
          expect(manager.getLeafId()).toBe(leaf);
          expect(
            session.messages.some((message) => JSON.stringify(message).includes("abandoned")),
          ).toBe(true);
          expect(state.historyLeaf?.entryId).toBe(leaf);
          const after = await (await call(`/session/${state.id}/branches`)).json();
          expect(after.activeEntryId).toBe(leaf);
          expect(
            after.branches.some((branch: { entryId: string }) => branch.entryId === leaf),
          ).toBe(false);
          await reattach();
          expect(state.session!.sessionManager.getLeafId()).toBe(leaf);
          expect(
            state.session!.messages.some((message) =>
              JSON.stringify(message).includes("abandoned"),
            ),
          ).toBe(true);
        },
      );
    });
  }

  // Pi 1.8 moves a user or custom message selected at the leaf to its parent,
  // where 1.5 treated it as a no-op; the "at" re-branch must undo that.
  test("switching to the reply-less prompt the session is already on keeps it", async () => {
    await withSdkSession({ clientSessionKey: "branch-leaf-same" }, async ({ state }) => {
      const session = state.session!;
      const manager = session.sessionManager;
      manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
      const leaf = manager.appendMessage({ role: "user", content: "pending prompt", timestamp: 0 });
      session.refreshContext();
      const switched = await call(`/session/${state.id}/branches/${leaf}`, { method: "POST" });
      expect(switched.status).toBe(200);
      expect(manager.getLeafId()).toBe(leaf);
      expect(state.historyLeaf?.entryId).toBe(leaf);
      expect(
        session.messages.some((message) => JSON.stringify(message).includes("pending prompt")),
      ).toBe(true);
    });
  });

  test("a rewind of the reply-less prompt at the leaf cuts it", async () => {
    await withSdkSession({ clientSessionKey: "rewind-leaf-prompt" }, async ({ state }) => {
      const session = state.session!;
      const manager = session.sessionManager;
      const root = manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
      const leaf = manager.appendMessage({ role: "user", content: "pending prompt", timestamp: 0 });
      session.refreshContext();
      const rewound = await call(`/session/${state.id}/rewind-messages`, {
        method: "POST",
        body: JSON.stringify({ messageId: leaf }),
      });
      expect(rewound.status).toBe(200);
      expect(manager.getLeafId()).toBe(root);
      expect(state.historyLeaf?.entryId).toBe(root);
      expect(
        session.messages.some((message) => JSON.stringify(message).includes("pending prompt")),
      ).toBe(false);
    });
  });

  for (const leafKind of ["answer", "reply-less prompt"] as const) {
    test(`a summarized switch stopped during the summary leaves the ${leafKind} leaf in place`, async () => {
      await withSdkSession(
        { clientSessionKey: `branch-summary-stop-${leafKind.replaceAll(" ", "-")}` },
        async ({ state }) => {
          const session = state.session!;
          const manager = session.sessionManager;
          const model = session.model!;
          const reply = (
            text: string,
            stopReason: "stop" | "aborted" = "stop",
          ): AssistantMessage => ({
            role: "assistant",
            api: model.api,
            provider: model.provider,
            model: model.id,
            timestamp: 0,
            stopReason,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            content: text ? [{ type: "text", text }] : [],
          });
          const root = manager.appendMessage({ role: "user", content: "root", timestamp: 0 });
          const target = manager.appendMessage(reply("kept answer"));
          manager.branch(root);
          const prompt = manager.appendMessage({
            role: "user",
            content: "left prompt",
            timestamp: 0,
          });
          const leaf = leafKind === "answer" ? manager.appendMessage(reply("left answer")) : prompt;
          session.refreshContext();
          const entriesBefore = manager.getEntryCount();

          // The summary request is held until the bridge aborts it, then ends
          // the way a provider stream does when its signal fires.
          const summaryRequested = Promise.withResolvers<void>();
          session.agent.streamFunction = (_model, _context, options) => {
            summaryRequested.resolve();
            const stream = createAssistantMessageEventStream();
            const finish = () => {
              const message = reply("", "aborted");
              stream.push({ type: "error", reason: "aborted", error: message });
              stream.end(message);
            };
            if (options?.signal?.aborted) finish();
            else options?.signal?.addEventListener("abort", finish, { once: true });
            return stream;
          };

          const switching = call(`/session/${state.id}/branches/${target}`, {
            method: "POST",
            body: JSON.stringify({ summarize: true }),
          });
          await summaryRequested.promise;
          const cancelled = await call(`/session/${state.id}/cancel`, { method: "POST" });
          expect(cancelled.status).toBe(200);
          expect(await cancelled.json()).toEqual({ cancelled: true });

          const answer = await switching;
          expect(answer.status).toBe(409);
          expect(await answer.json()).toMatchObject({ cancelled: true, reason: "cancelled" });
          expect(manager.getLeafId()).toBe(leaf);
          expect(manager.getEntryCount()).toBe(entriesBefore);
          expect(manager.getEntries().some((entry) => entry.type === "branch_summary")).toBe(false);
          expect(state.historyLeaf).toBeUndefined();
          expect(
            session.messages.some((message) => JSON.stringify(message).includes("left prompt")),
          ).toBe(true);
          expect(state.branchSummary).toBeUndefined();
          expect(state.dispatching).toBe(false);
        },
      );
    });
  }
});

describe("sub-agent spend (Pi 1.8.0 pi.appendUsage)", () => {
  test("usage an extension records mid-turn is in the turn's cost and named as sub-agent spend", async () => {
    await withSdkSession({ clientSessionKey: "sdk-append-usage" }, async ({ state, prompt }) => {
      const session = state.session!;
      // What `pi.appendUsage()` calls (`dist/core/extensions/loader.js`).
      const runtime = (
        session.extensionRunner as unknown as {
          runtime: { appendUsage(record: Record<string, unknown>): void };
        }
      ).runtime;
      const usage = (input: number, output: number, cost: number) => ({
        input,
        output,
        cacheRead: 10,
        cacheWrite: 0,
        totalTokens: input + output + 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost },
      });
      const previous = session.agent.streamFunction;
      session.agent.streamFunction = (model, context, options) => {
        runtime.appendUsage({
          kind: "subagent",
          provider: "anthropic",
          model: "claude-haiku-5",
          usage: usage(100, 20, 0.25),
          note: "explorer",
        });
        runtime.appendUsage({
          kind: "subagent",
          provider: "anthropic",
          model: "claude-haiku-5",
          usage: usage(50, 5, 0.125),
        });
        return previous(model, context, options);
      };
      await prompt("Delegate.");
      await waitFor(() => state.status === "idle" && !state.dispatching);
      const turn = state.usage?.turns?.at(-1);
      expect(turn).toMatchObject({
        costUsd: 0.375,
        subagentCostUsd: 0.375,
        subagentTokens: { input: 170, output: 25 },
      });
      const published = await (await call(`/session/${state.id}/status`)).json();
      expect(published.contextUsage.turns.at(-1)).toMatchObject({ subagentCostUsd: 0.375 });
    });
  });
});

describe("interruption source", () => {
  function interruptionRows(state: SessionState) {
    return state.messages.flatMap((message) =>
      message.parts.flatMap((part) =>
        part.type === "status" && part.interruption
          ? [{ content: part.content, interruption: part.interruption }]
          : [],
      ),
    );
  }

  /** A model call that waits for its abort signal and then ends aborted. */
  function holdUntilAborted(state: SessionState, onCall: () => void): void {
    const session = state.session!;
    session.agent.streamFunction = (model, _context, options) => {
      const stream = createAssistantMessageEventStream();
      const finish = () => {
        const message = {
          role: "assistant" as const,
          api: model.api,
          provider: model.provider,
          model: model.id,
          timestamp: Date.now(),
          stopReason: "aborted" as const,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          content: [],
        };
        stream.push({ type: "error", reason: "aborted", error: message });
        stream.end(message);
      };
      if (options?.signal?.aborted) finish();
      else options?.signal?.addEventListener("abort", finish, { once: true });
      onCall();
      return stream;
    };
  }

  test("an extension's ctx.abort() ends the turn interrupted by the session", async () => {
    await withSdkSession(
      { clientSessionKey: "sdk-interrupt-session" },
      async ({ state, prompt }) => {
        const runner = state.session!.extensionRunner as unknown as { abortFn: () => void };
        holdUntilAborted(state, () => runner.abortFn());
        await prompt("Run.");
        await waitFor(() => state.status === "idle" && !state.dispatching);
        expect(state.lastInterruption).toEqual({ source: "session" });
        expect(interruptionRows(state)).toEqual([
          { content: "Stopped by the session", interruption: { source: "session" } },
        ]);
      },
    );
  });

  test("a cancel route ends the turn interrupted by the user", async () => {
    await withSdkSession({ clientSessionKey: "sdk-interrupt-user" }, async ({ state, prompt }) => {
      let called = false;
      holdUntilAborted(state, () => {
        called = true;
      });
      await prompt("Run.");
      await waitFor(() => called);
      const cancelled = await call(`/session/${state.id}/cancel`, { method: "POST" });
      expect(cancelled.status).toBe(200);
      await waitFor(() => state.status === "idle" && !state.dispatching);
      expect(state.lastInterruption).toEqual({ source: "user" });
      const row = [{ content: "Interrupted by user", interruption: { source: "user" } }];
      expect(interruptionRows(state)).toEqual(row);

      // A re-render from Pi's own file (here a switch onto the current leaf)
      // writes the same single row after the turn it ended.
      const leaf = state.session!.sessionManager.getLeafId();
      const switched = await call(`/session/${state.id}/branches/${leaf}`, { method: "POST" });
      expect(switched.status).toBe(200);
      expect(interruptionRows(state)).toEqual(row);
      expect(state.messages.at(-1)?.parts[0]).toMatchObject({ interruption: { source: "user" } });
    });
  });
});

describe("runtime diagnostics (Pi 1.6.0 takeUnreportedDiagnostics)", () => {
  test("an invalid models.json is a config-not-applied warning notice with a stable id, once", async () => {
    await withSdkSession(
      { clientSessionKey: "sdk-models-json-warning", modelsJson: '{ "providers": ' },
      async ({ state, reattach }) => {
        const read = async () => {
          const health = await (await call(`/session/${state.id}/runtime-health`)).json();
          const coded = (notices: Array<{ method?: string }> = []) =>
            notices.filter((notice) => notice.method === "models/config");
          // The top-level notices the backend reads carry the same code and id.
          expect(coded(health.notices)).toEqual(coded(health.summary.notices));
          return coded(health.summary.notices);
        };
        const [notice] = await read();
        expect(notice).toMatchObject({
          code: "config-not-applied",
          id: "pi:config-not-applied",
          severity: "warning",
          source: "provider",
          count: 1,
        });
        expect(JSON.stringify(notice)).not.toContain(tmpdir());
        // A reattach builds a new runtime, which reports it again into the same notice.
        await reattach();
        expect((await read())[0]).toMatchObject({ id: "pi:config-not-applied" });
      },
    );
  });
});

describe("extension dialogs (Pi 1.6.1 blockedKind)", () => {
  test("the bound UI context raises a permission approval and a question card over HTTP", async () => {
    await withSdkSession({ clientSessionKey: "sdk-extension-dialogs" }, async ({ state }) => {
      const runner = state.session!.extensionRunner;
      expect(runner.hasUI()).toBe(true);
      const ui = runner.getUIContext();

      const permitted = ui.confirm("Deploy now?", "Ships the build", { blockedKind: "permission" });
      const listed = await (await call(`/session/${state.id}/approvals`)).json();
      expect(listed.approvals).toEqual([
        expect.objectContaining({
          kind: "permission",
          title: "Deploy now?",
          reason: "Ships the build",
        }),
      ]);
      const approved = await call(
        `/session/${state.id}/approvals/${listed.approvals[0].approvalId}`,
        {
          method: "POST",
          body: JSON.stringify({ decision: "approve" }),
        },
      );
      expect(approved.status).toBe(200);
      expect(await permitted).toBe(true);

      const chosen = ui.select("Which target?", ["staging", "production"], {
        blockedKind: "question",
      });
      const asked = await (await call(`/session/${state.id}/interactions`)).json();
      expect(asked.interactions).toEqual([
        expect.objectContaining({ kind: "question", blockedKind: "question", isBlocking: true }),
      ]);
      const id = asked.interactions[0].interactionId;
      const option = asked.interactions[0].questions[0].options[0];
      expect(option).toEqual({ label: "staging", value: "0" });
      const held = await call(`/session/${state.id}/interactions/${id}/hold`, {
        method: "POST",
        body: JSON.stringify({ held: true }),
      });
      expect(held.status).toBe(200);
      const answered = await call(`/session/${state.id}/interactions/${id}`, {
        method: "POST",
        body: JSON.stringify({ action: "accept", answers: { answer: [option.value] } }),
      });
      expect(answered.status).toBe(200);
      expect(await chosen).toBe("staging");
      const gone = await call(`/session/${state.id}/interactions/${id}`, {
        method: "POST",
        body: JSON.stringify({ action: "accept", answers: { answer: [option.value] } }),
      });
      expect(gone.status).toBe(404);
    });
  });
});

describe("forking", () => {
  test("a fork at a prompt goes through Pi's runtime and hands the prompt back as a draft", async () => {
    await withSdkSession({ clientSessionKey: "sdk-fork" }, async ({ state, prompt }) => {
      for (const text of ["First.", "Second."]) {
        await prompt(text);
        await state.session!.agent.waitForIdle();
        await waitFor(() => state.status === "idle");
      }
      const userText = (entry: { type: string; message?: unknown }) => {
        const message = entry.type === "message" ? (entry.message as { role?: string }) : {};
        return message.role === "user" ? JSON.stringify(entry.message) : undefined;
      };
      const second = state
        .session!.sessionManager.getBranch()
        .find((entry) => userText(entry)?.includes("Second."))!;
      expect(second).toBeDefined();

      const response = await call(`/session/${state.id}/fork`, {
        method: "POST",
        body: JSON.stringify({ upToMessageId: second.id }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      const body = (await response.json()) as { sessionId: string; draft?: string };
      const forked = sessions.get(body.sessionId)!;
      try {
        expect(forked).not.toBe(state);
        expect(body.draft).toBe("Second.");
        // The fork owns the runtime that made it, so its extensions are Pi's.
        expect(forked.runtime).toBeDefined();
        expect(forked.session).toBe(forked.runtime!.session);
        expect(forked.sessionFile).not.toBe(state.sessionFile);
        expect(forked.piSessionId).not.toBe(state.piSessionId);
        // Cut before the prompt: the first exchange is kept, the second is not.
        const prompts = forked
          .session!.sessionManager.getBranch()
          .map(userText)
          .filter((text) => text !== undefined);
        expect(prompts.some((text) => text.includes("First."))).toBe(true);
        expect(prompts.some((text) => text.includes("Second."))).toBe(false);
        // The parent is untouched.
        expect(
          state.session!.sessionManager.getBranch().some((entry) => entry.id === second.id),
        ).toBe(true);
      } finally {
        await closeSession(forked);
        sessions.delete(forked.id);
      }
    });
  });
});

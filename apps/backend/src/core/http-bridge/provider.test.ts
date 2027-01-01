import { describe, expect, spyOn, test } from "bun:test";
import { BridgePolicyWideningRefusedError } from "../agent-provider-contract.js";
import { AGENT_INTERACTION_LIMITS } from "@orkestrator/protocol/agent-interactions";
import { READ_ONLY_COMMAND_SANDBOX_REASON_MAX_CHARS } from "@orkestrator/protocol/native-agent";
import {
  AmbiguousPromptDispatchError,
  PromptRejectedError,
  ProviderUnavailableError,
  ProviderUnreachableError,
  readProviderStatus,
} from "../native-agent/provider.js";
import {
  claudeConnection,
  codexConnection,
  cursorConnection,
  grokConnection,
  httpProvider,
  piConnection,
} from "../agent-provider-test-support.js";
import { normalizeProviderAuthNotice, normalizeProviderReadiness } from "./transport.js";
import { readHttpBridgeSessionState } from "./progressive.js";
import { PlanUsageState } from "../plan-usage/cache.js";
import { HttpBridgeProvider } from "./provider.js";

describe("HTTP bridge provider", () => {
  const operations = {
    create: (provider: ReturnType<typeof httpProvider>["provider"]) =>
      provider.createSession("build", "Build task"),
    send: (provider: ReturnType<typeof httpProvider>["provider"]) =>
      provider.send("session-1", "Build it", { requestId: "request-1" }),
    status: (provider: ReturnType<typeof httpProvider>["provider"]) => provider.status("session-1"),
    messages: (provider: ReturnType<typeof httpProvider>["provider"]) =>
      provider.messages("session-1"),
    structured: (provider: ReturnType<typeof httpProvider>["provider"]) =>
      provider.structured("session-1", "request-1"),
    abort: (provider: ReturnType<typeof httpProvider>["provider"]) => provider.abort("session-1"),
  };

  test("Claude liveness never supplies the subsequent state snapshot", async () => {
    const { provider, requests } = httpProvider((url) =>
      Response.json(url.endsWith("/liveness") ? { status: "error" } : { status: "running" }),
    );
    expect(await provider.sessionLiveness!("s/1")).toBe("error");
    expect(await provider.status("s/1")).toBe("running");
    expect(requests.map(({ url }) => url)).toEqual([
      "http://claude.test/session/s%2F1/liveness",
      "http://claude.test/session/s%2F1",
    ]);
  });

  test("only absent routes allow fallback after a Claude liveness request", async () => {
    for (const status of [404, 405]) {
      const { provider } = httpProvider(() => new Response(null, { status }));
      expect(await provider.sessionLiveness!("s")).toBeUndefined();
    }
    for (const status of [200, 503]) {
      const { provider } = httpProvider(() => Response.json({}, { status }));
      await expect(provider.sessionLiveness!("s")).rejects.toThrow(ProviderUnavailableError);
    }
  });

  test("creates sessions with authenticated, agent-specific payloads", async () => {
    const { provider, requests } = httpProvider(() => Response.json({ sessionId: "session-1" }));

    await expect(provider.createSession("build", "Build task")).resolves.toBe("session-1");
    const request = requests[0]!;
    expect(request.url).toBe("http://claude.test/session/create");
    expect(new Headers(request.init.headers).get("X-Orkestrator-Claude-Token")).toBe("test-token");
    expect(JSON.parse(String(request.init.body))).toEqual({ title: "Build task" });
  });

  test("sends policies in a wire form every released bridge still validates", async () => {
    const policy = {
      id: "pipeline" as const,
      sandbox: "none" as const,
      approvals: "auto-approve" as const,
      projectResources: true,
      networkAccess: "full" as const,
      capabilityPolicy: {
        deny: ["shell.mutate", "git.push", "subagents", "mcp:docs", "orkestrator:mail"] as const,
      },
    };
    const wire = {
      deny: ["shell.mutate"],
      extendedDeny: ["git.push", "subagents", "mcp:docs"],
    };
    for (const [connection, projectResources] of [
      [claudeConnection, true],
      [codexConnection, true],
      [cursorConnection, true],
      [piConnection, true],
      [grokConnection, false],
    ] as const) {
      const created = httpProvider(() => Response.json({ sessionId: "session-1" }), connection);
      await created.provider.createSession("build", "Graph node", {
        policy: { ...policy, capabilityPolicy: { deny: [...policy.capabilityPolicy.deny] } },
      });
      const sent = JSON.parse(String(created.requests[0]!.init.body)).policy;
      expect(sent.capabilityPolicy).toEqual(wire);
      // Claude, Codex, Cursor and Pi name an MCP server themselves (item 404);
      // on Grok repository config goes instead.
      expect(sent.projectResources).toBe(projectResources);

      const resumed = httpProvider(
        () => Response.json({ sessionId: "session-1", status: "idle" }),
        connection,
      );
      await resumed.provider.resumeSession!("session-1", undefined, {
        ...policy,
        capabilityPolicy: { deny: [...policy.capabilityPolicy.deny] },
      });
      const resumeBodies = resumed.requests
        .map((request) => (request.init.body ? JSON.parse(String(request.init.body)) : {}))
        .filter((body) => body.policy);
      expect(resumeBodies.length).toBe(1);
      expect(resumeBodies[0].policy.capabilityPolicy).toEqual(wire);
    }
  });

  test("leaves the default model alone on bridges whose prompts carry the model", () => {
    for (const connection of [claudeConnection, piConnection, cursorConnection, grokConnection]) {
      expect(httpProvider(() => Response.json({}), connection).provider.resolveDefaultModel).toBe(
        undefined,
      );
    }
  });

  test("forwards tab-scoped MCP credentials in Claude, Codex, Pi, Cursor, and Grok request bodies", async () => {
    const agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
    for (const connection of [
      claudeConnection,
      codexConnection,
      piConnection,
      cursorConnection,
      grokConnection,
    ]) {
      const created = httpProvider(() => Response.json({ sessionId: "session-1" }), connection);
      await created.provider.createSession("build", "Scoped", { agentMcp });
      expect(JSON.parse(String(created.requests[0]!.init.body)).agentMcp).toEqual(agentMcp);

      const sent = httpProvider(() => Response.json({ status: "processing" }), connection);
      await sent.provider.send("session-1", "work", { requestId: "request-1", agentMcp });
      expect(JSON.parse(String(sent.requests[0]!.init.body)).agentMcp).toEqual(agentMcp);
    }
  });

  test.each([
    ["cursor" as const, cursorConnection],
    ["pi" as const, piConnection],
    ["grok" as const, grokConnection],
  ])(
    "forwards the per-attempt %s workflow-result MCP connection on prompt and attach",
    async (_agent, connection) => {
      const agentMcp = {
        url: "http://127.0.0.1:4567/mcp",
        token: "attempt-token",
        workflowResultCapability: "signed-attempt-capability",
      };
      const sent = httpProvider(() => Response.json({ status: "processing" }), connection);
      await sent.provider.send("session-1", "work", { requestId: "request-1", agentMcp });
      expect(JSON.parse(String(sent.requests[0]!.init.body)).agentMcp).toEqual(agentMcp);

      const attached = httpProvider(() => Response.json({ status: "idle" }), connection);
      await attached.provider.prepareDispatch?.("session-1", {
        agentMcp,
        workflowResultTool: "submit_review_report",
      });
      expect(JSON.parse(String(attached.requests[0]!.init.body)).agentMcp).toEqual(agentMcp);
    },
  );

  test("uses only the restricted tab token for HTTP bridge review prompts", async () => {
    const agentMcp = {
      url: "http://127.0.0.1:4567/mcp",
      token: "write-token",
      readOnlyToken: "read-token",
    };
    for (const connection of [
      claudeConnection,
      codexConnection,
      cursorConnection,
      grokConnection,
      piConnection,
    ]) {
      const provider = httpProvider(() => Response.json({ status: "processing" }), connection);
      await provider.provider.send("session-1", "review", {
        requestId: "r1",
        readOnly: true,
        agentMcp,
      });
      expect(JSON.parse(String(provider.requests[0]!.init.body)).agentMcp).toEqual({
        url: agentMcp.url,
        token: agentMcp.readOnlyToken,
      });
    }
    const provider = httpProvider(() => Response.json({ attached: true }), cursorConnection);
    await provider.provider.prepareDispatch?.("session-1", { readOnly: true, agentMcp });
    expect(JSON.parse(String(provider.requests[0]!.init.body)).agentMcp).toEqual({
      url: agentMcp.url,
      token: agentMcp.readOnlyToken,
    });
  });

  test("tells Grok and Pi which attempt a workflow-result turn runs for", async () => {
    const agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "attempt-token" };
    const attempt = {
      requestId: "request-1",
      readOnly: true,
      agentMcp,
      workflowResultTool: "submit_review_report",
      workflowResultKey: "11111111-1111-4111-8111-111111111111",
    };
    for (const connection of [grokConnection, piConnection]) {
      const sent = httpProvider(() => Response.json({ status: "processing" }), connection);
      await sent.provider.send("session-1", "review", attempt);
      expect(JSON.parse(String(sent.requests[0]!.init.body))).toMatchObject({
        workflowResultTool: "submit_review_report",
        workflowResultKey: "11111111-1111-4111-8111-111111111111",
      });
      // Without the attempt's own connection there is no attempt to name.
      const ordinary = httpProvider(() => Response.json({ status: "processing" }), connection);
      await ordinary.provider.send("session-1", "review", { ...attempt, agentMcp: undefined });
      const body = JSON.parse(String(ordinary.requests[0]!.init.body));
      expect(body.workflowResultTool).toBeUndefined();
      expect(body.workflowResultKey).toBeUndefined();
    }
    // Cursor and Claude also hold a declared attempt's tools to its key.
    for (const connection of [cursorConnection, claudeConnection]) {
      const sent = httpProvider(() => Response.json({ status: "processing" }), connection);
      await sent.provider.send("session-1", "review", attempt);
      expect(JSON.parse(String(sent.requests[0]!.init.body))).toMatchObject({
        workflowResultTool: "submit_review_report",
        workflowResultKey: "11111111-1111-4111-8111-111111111111",
      });
    }
  });

  test("tells every gating bridge a graph activation's slots and extra tools", async () => {
    const agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "activation-token" };
    const workflowResultSlots = [
      { tool: "submit_brief", resultKey: "activation-brief" },
      { tool: "submit_risks", resultKey: "activation-risks" },
    ];
    const activation = {
      requestId: "request-1",
      readOnly: true,
      agentMcp,
      workflowResultTool: "submit_brief",
      workflowResultKey: "activation-brief",
      workflowResultSlots,
      workflowResultExtraTools: ["read_artifact", "ask_human"],
    };
    for (const connection of [
      claudeConnection,
      codexConnection,
      cursorConnection,
      grokConnection,
      piConnection,
    ]) {
      const sent = httpProvider(() => Response.json({ status: "processing" }), connection);
      await sent.provider.send("session-1", "work", activation);
      expect(JSON.parse(String(sent.requests[0]!.init.body))).toMatchObject({
        workflowResultTool: "submit_brief",
        workflowResultKey: "activation-brief",
        workflowResultSlots,
        workflowResultExtraTools: ["read_artifact", "ask_human"],
      });
      // Without the activation's own connection there is no attempt to name.
      const ordinary = httpProvider(() => Response.json({ status: "processing" }), connection);
      await ordinary.provider.send("session-1", "work", { ...activation, agentMcp: undefined });
      const body = JSON.parse(String(ordinary.requests[0]!.init.body));
      expect(body.workflowResultKey).toBeUndefined();
      expect(body.workflowResultSlots).toBeUndefined();
      expect(body.workflowResultExtraTools).toBeUndefined();
    }
    // A single-slot turn sends no slot list.
    const single = httpProvider(() => Response.json({ status: "processing" }), piConnection);
    await single.provider.send("session-1", "work", {
      requestId: "request-2",
      agentMcp,
      workflowResultTool: "submit_brief",
      workflowResultKey: "activation-brief",
    });
    const body = JSON.parse(String(single.requests[0]!.init.body));
    expect(body.workflowResultSlots).toBeUndefined();
    expect(body.workflowResultExtraTools).toBeUndefined();
  });

  test("forwards Codex's selected workflow-result tool with its attempt connection", async () => {
    const agentMcp = {
      url: "http://127.0.0.1:4567/mcp",
      token: "attempt-token",
    };
    const sent = httpProvider(() => Response.json({ status: "processing" }), codexConnection);

    await sent.provider.send("session-1", "report", {
      requestId: "request-1",
      readOnly: true,
      agentMcp,
      workflowResultTool: "submit_consolidated_review",
    });

    expect(JSON.parse(String(sent.requests[0]!.init.body))).toMatchObject({
      readOnly: true,
      agentMcp,
      workflowResultTool: "submit_consolidated_review",
    });
  });

  test("uses the connection speed default for session creation and prompt dispatch", async () => {
    const cursor = httpProvider(() => Response.json({ sessionId: "cursor-session" }), {
      ...cursorConnection,
      fastMode: true,
    });
    await cursor.provider.createSession("build", "Fast cursor");
    expect(JSON.parse(String(cursor.requests[0]!.init.body))).toMatchObject({ fastMode: true });

    const claude = httpProvider(() => Response.json({}), {
      ...claudeConnection,
      fastMode: false,
    });
    await claude.provider.send("claude-session", "Build it", { requestId: "request-1" });
    expect(JSON.parse(String(claude.requests[0]!.init.body))).toMatchObject({ fastMode: false });
  });

  test.each([
    ["cursor" as const, cursorConnection],
    ["grok" as const, grokConnection],
    ["pi" as const, piConnection],
  ])("lists and resumes %s sessions through the bridge", async (_agent, connection) => {
    const { provider, requests } = httpProvider((url) => {
      if (url.endsWith("/session/list")) {
        return Response.json({
          sessions: [
            {
              id: "opaque-session",
              title: "Previous work",
              updatedAt: "2026-08-14T20:00:00.000Z",
              messageCount: 7,
              parentId: "parent-session",
              branchLabel: "Alternative",
            },
          ],
        });
      }
      if (url.endsWith("/session/resume")) {
        return Response.json({ sessionId: "bridge-session" }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    }, connection);

    await expect(provider.listResumableSessions?.()).resolves.toEqual([
      {
        sessionId: "opaque-session",
        title: "Previous work",
        updatedAt: "2026-08-14T20:00:00.000Z",
        detail: "7 messages",
        parentId: "parent-session",
        branchLabel: "Alternative",
      },
    ]);
    const policy = {
      id: "interactive-host" as const,
      sandbox: "provider" as const,
      approvals: "deny" as const,
      projectResources: false,
      networkAccess: "restricted" as const,
    };
    await expect(
      provider.resumeSession?.(
        "opaque-session",
        {
          modelId: "model-a",
          reasoningId: "high",
          mode: "plan",
          fastMode: true,
        },
        policy,
      ),
    ).resolves.toBe("bridge-session");

    expect(requests.map((request) => [request.url, request.init.method ?? "GET"])).toEqual([
      [`${connection.baseUrl}/session/list`, "GET"],
      [`${connection.baseUrl}/session/resume`, "POST"],
    ]);
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      sessionId: "opaque-session",
      modelId: "model-a",
      reasoningId: "high",
      mode: "plan",
      fastMode: true,
      policy,
    });
  });

  test("applies policy to a resumed Claude session before returning it", async () => {
    const { provider, requests } = httpProvider(() => Response.json({ ok: true }));
    const policy = {
      id: "interactive-host" as const,
      sandbox: "provider" as const,
      approvals: "ask" as const,
      projectResources: false,
      networkAccess: "restricted" as const,
    };

    await expect(provider.resumeSession?.("claude-session", undefined, policy)).resolves.toBe(
      "claude-session",
    );
    expect(requests.map((request) => [request.url, request.init.method ?? "GET"])).toEqual([
      ["http://claude.test/session/claude-session", "GET"],
      ["http://claude.test/session/claude-session/config", "POST"],
    ]);
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({ policy });
  });

  test("a refused wider policy fails a resume on every bridge, saying why", async () => {
    const refusal = {
      error: "Execution policy can only be narrowed on a live session.",
      code: "policy-widening-refused",
      widened: ["approvals"],
    };
    const policy = {
      id: "interactive-host" as const,
      sandbox: "provider" as const,
      approvals: "auto-approve" as const,
      projectResources: false,
      networkAccess: "full" as const,
    };
    for (const connection of [
      claudeConnection,
      codexConnection,
      cursorConnection,
      piConnection,
      grokConnection,
    ]) {
      const { provider } = httpProvider(
        (url: string) =>
          url.endsWith("/session/session-1")
            ? Response.json({ id: "session-1" })
            : Response.json(refusal, { status: 403 }),
        connection,
      );
      const refused = provider.resumeSession!("session-1", undefined, policy);
      await expect(refused).rejects.toThrow(/HTTP 403\): Execution policy can only be narrowed/);
      // The session operations restart the bridge on this type, and only this type.
      await expect(refused).rejects.toBeInstanceOf(BridgePolicyWideningRefusedError);
    }
  });

  test("normalizes hostile authentication payloads", async () => {
    const { provider } = httpProvider(() =>
      Response.json({
        state: 42,
        account: { label: "a".repeat(400), plan: "p".repeat(400) },
        signIn: { kind: "future-flow", hint: "h".repeat(4_000) },
        providers: Array.from({ length: 140 }, (_, index) => ({
          id: `provider-${index}`,
          label: "l".repeat(400),
          state: index === 0 ? "signed-in" : "future-state",
          method: "future-method",
        })),
        signOut: "yes",
      }),
    );

    const status = await provider.authStatus?.();
    expect(status).toMatchObject({ state: "unknown" });
    expect(status?.account?.label).toHaveLength(256);
    expect(status?.account?.plan).toHaveLength(256);
    expect(status?.signIn).toBeUndefined();
    expect(status?.signOut).toBeUndefined();
    expect(status?.providers).toHaveLength(128);
    expect(status?.providers?.[0]).toEqual({
      id: "provider-0",
      label: "l".repeat(256),
      state: "signed-in",
    });
    expect(status?.providers?.[1]?.state).toBe("unknown");
  });

  test("uses a neutral source for sourceless and future slash commands", async () => {
    const { provider } = httpProvider((url) =>
      url.endsWith("/commands")
        ? Response.json({
            catalogueVersion: 1,
            status: "ready",
            commands: [
              { name: "/legacy", id: "claude:/legacy", executionKind: "provider-prompt" },
              {
                name: "/future",
                id: "claude:/future",
                executionKind: "provider-prompt",
                source: "workspace-pack",
              },
            ],
          })
        : new Response(null, { status: 404 }),
    );

    await expect(provider.slashCommands?.("session-1")).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "/legacy", source: "unknown" }),
        expect.objectContaining({ name: "/future", source: "unknown" }),
      ]),
    );
  });

  test("never falls back to a global slash-command route for older bridges", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { provider, requests } = httpProvider((url) => {
        if (url.endsWith("/session/session-1/commands")) {
          return new Response(null, { status: 404 });
        }
        if (url.endsWith("/global/slash-commands")) {
          return Response.json({ commands: [{ name: "/legacy", source: "builtin" }] });
        }
        return new Response(null, { status: 404 });
      }, cursorConnection);

      await expect(provider.slashCommands?.("session-1")).rejects.toMatchObject({
        catalogueErrorCode: "outdated-bridge",
      });
      expect(requests.map((request) => request.url)).toEqual([
        `${cursorConnection.baseUrl}/session/session-1/commands`,
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  for (const [agent, connection] of [
    ["cursor" as const, cursorConnection],
    ["grok" as const, grokConnection],
    ["pi" as const, piConnection],
  ] as const) {
    test(`rejects malformed ${agent} session responses`, async () => {
      const malformedList = httpProvider(
        (url) =>
          url.endsWith("/session/list")
            ? Response.json({ sessions: "not-an-array" })
            : new Response(null, { status: 404 }),
        connection,
      );
      await expect(malformedList.provider.listResumableSessions?.()).rejects.toBeInstanceOf(
        ProviderUnavailableError,
      );

      const malformedResume = httpProvider(
        (url) =>
          url.endsWith("/session/resume")
            ? Response.json({ status: "idle" }, { status: 201 })
            : new Response(null, { status: 404 }),
        connection,
      );
      await expect(
        malformedResume.provider.resumeSession?.("opaque-session"),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
    });

    test(`surfaces why ${agent} cannot list its own sessions`, async () => {
      const { provider } = httpProvider(
        (url) =>
          url.endsWith("/session/list")
            ? Response.json(
                { error: `${agent} cannot list resumable ACP sessions` },
                { status: 410 },
              )
            : new Response(null, { status: 404 }),
        connection,
      );

      // Preserve the exact reason without a prefix, and keep semantic 4xx
      // failures as plain Errors rather than transient reconnect failures.
      const failure = await provider.listResumableSessions!().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect((failure as Error).constructor).toBe(Error);
      expect((failure as Error).message).toBe(`${agent} cannot list resumable ACP sessions`);
    });
  }

  test("treats a successful empty structured result as pending", async () => {
    const { provider } = httpProvider(() => Response.json({ structuredOutput: null }));

    await expect(provider.structured("session-1", "request-1")).resolves.toBeNull();
  });

  test("does not disguise structured-output transport failures as pending", async () => {
    for (const status of [404, 429, 500]) {
      const { provider } = httpProvider(() => new Response(null, { status }));
      const promise = provider.structured("session-1", "request-1");
      if (status >= 429) {
        await expect(promise).rejects.toBeInstanceOf(ProviderUnavailableError);
      } else {
        await expect(promise).rejects.toThrow(`failed (HTTP ${status})`);
      }
    }
  });

  for (const status of [408, 425, 429, 500]) {
    test(`classifies HTTP ${status} as transient for every operation`, async () => {
      for (const operation of Object.values(operations)) {
        const { provider } = httpProvider(() => new Response(null, { status }));
        await expect(operation(provider)).rejects.toBeInstanceOf(ProviderUnavailableError);
      }
    });
  }

  test("keeps semantic 4xx responses out of reconnect recovery", async () => {
    const missing = httpProvider(() => new Response(null, { status: 404 }));
    await expect(missing.provider.status("session-1")).resolves.toBe("missing");

    const rejected = httpProvider(() => new Response(null, { status: 400 }));
    await expect(
      rejected.provider.send("session-1", "Build it", {
        requestId: "request-1",
      }),
    ).rejects.toBeInstanceOf(PromptRejectedError);

    for (const operation of [
      operations.create,
      operations.messages,
      operations.structured,
      operations.abort,
    ]) {
      const { provider } = httpProvider(() => new Response(null, { status: 400 }));
      let caught: unknown;
      try {
        await operation(provider);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(ProviderUnavailableError);
    }
  });

  test("maps prompt rejection separately from a transient dispatch failure", async () => {
    const rejected = httpProvider(() => new Response(null, { status: 400 }));
    await expect(rejected.provider.send("s", "prompt", { requestId: "r" })).rejects.toBeInstanceOf(
      PromptRejectedError,
    );

    const unavailable = httpProvider(() => new Response(null, { status: 503 }));
    await expect(
      unavailable.provider.send("s", "prompt", { requestId: "r" }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);

    for (const status of [404, 409]) {
      const raced = httpProvider(() => new Response(null, { status }));
      await expect(raced.provider.send("s", "prompt", { requestId: "r" })).rejects.toBeInstanceOf(
        ProviderUnavailableError,
      );
    }

    const ambiguous = httpProvider(() => {
      throw new Error("socket closed");
    });
    await expect(ambiguous.provider.send("s", "prompt", { requestId: "r" })).rejects.toBeInstanceOf(
      AmbiguousPromptDispatchError,
    );
  });

  test("surfaces a Codex result-tool refusal as a prompt rejection with the bridge reason", async () => {
    const message =
      "Codex could not offer submit_consolidated_review to this session: the orkestrator MCP server does not list submit_consolidated_review";
    const { provider } = httpProvider(
      () => Response.json({ error: message }, { status: 424 }),
      codexConnection,
    );
    const sent = provider.send("session-1", "Submit the report", {
      requestId: "consolidate",
      workflowResultTool: "submit_consolidated_review",
    });
    await expect(sent).rejects.toBeInstanceOf(PromptRejectedError);
    await expect(sent).rejects.toThrow(message);
  });

  test.each([
    [
      "Cursor",
      cursorConnection,
      "Cursor is not signed in. Sign in from Settings › Cursor, or set a Cursor API key.",
    ],
    [
      "Pi",
      piConnection,
      "Pi has no signed-in model provider. Sign in with /login in a Pi terminal tab, or set the provider's API key.",
    ],
    [
      "Grok",
      grokConnection,
      "Grok Build isn't signed in. Run grok login in a terminal to keep working.",
    ],
  ])(
    "surfaces a %s login rejection without an HTTP transport envelope",
    async (_name, connection, message) => {
      const { provider } = httpProvider(
        () => Response.json({ error: message, kind: "authentication-required" }, { status: 401 }),
        connection,
      );

      const error = await provider
        .send("session-1", "Build it", { requestId: "request-1" })
        .catch((rejection: unknown) => rejection);
      expect(error).toBeInstanceOf(PromptRejectedError);
      expect((error as Error).message).toBe(message);
      // Nothing was sent: a build may send the same prompt after a sign-in.
      expect((error as PromptRejectedError).signInRequired).toBe(true);
    },
  );

  test("the bridge's own refused token is not a provider sign-in", async () => {
    const { provider } = httpProvider(() =>
      Response.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const error = await provider
      .send("session-1", "Build it", { requestId: "request-1" })
      .catch((rejection: unknown) => rejection);
    expect(error).toBeInstanceOf(PromptRejectedError);
    expect((error as PromptRejectedError).signInRequired).toBe(false);
  });

  test.each([404, 409, 503])(
    "keeps a retryable HTTP %s dispatch refusal's reason",
    async (status) => {
      const reason =
        "Claude can't take this message yet: the enabled Claude plugins changed since this conversation's Claude process started, and that process is still running background work. Stop the background work to continue now, or wait for it to finish.";
      const explained = httpProvider(() => Response.json({ error: reason }, { status }));
      const error = await explained.provider
        .send("session-1", "Build it", { requestId: "request-1" })
        .catch((rejection: unknown) => rejection);
      // Still retryable: the refusal clears once the background work ends.
      expect(error).toBeInstanceOf(ProviderUnavailableError);
      expect(error).not.toBeInstanceOf(AmbiguousPromptDispatchError);
      // The bridge's reason alone: the person reads it as is.
      expect((error as Error).message).toBe(reason);

      const bare = httpProvider(() => new Response(null, { status }));
      await expect(
        bare.provider.send("session-1", "Build it", { requestId: "r" }),
      ).rejects.toMatchObject({
        message: `claude prompt dispatch is temporarily unavailable (HTTP ${status})`,
      });
    },
  );

  test.each([404, 409, 503])(
    "falls back to a retryable HTTP %s error for malformed or non-string dispatch details",
    async (status) => {
      for (const body of [
        "not json",
        '{"error":',
        "null",
        '"reason"',
        "[]",
        "{}",
        ...[null, false, 42, {}, ["reason"], "", " \r\n\t "].map((error) =>
          JSON.stringify({ error }),
        ),
      ]) {
        const { provider, requests } = httpProvider(() => new Response(body, { status }));
        const sent = provider.send("session-1", "Build it", { requestId: "request-1" });
        await expect(sent).rejects.toBeInstanceOf(ProviderUnavailableError);
        await expect(sent).rejects.not.toBeInstanceOf(AmbiguousPromptDispatchError);
        await expect(sent).rejects.toMatchObject({
          message: `claude prompt dispatch is temporarily unavailable (HTTP ${status})`,
        });
        expect(requests).toHaveLength(1);
      }
    },
  );

  test.each([404, 409, 503])(
    "flattens and bounds retryable HTTP %s dispatch details",
    async (status) => {
      for (const [reason, detail] of [
        [" \r\nWaiting\tfor\r\nbackground work\n ", "Waiting for background work"],
        [` \n${"x".repeat(500)}\tshould be truncated `, "x".repeat(500)],
      ]) {
        const { provider } = httpProvider(() => Response.json({ error: reason }, { status }));
        const sent = provider.send("session-1", "Build it", { requestId: "request-1" });
        await expect(sent).rejects.toBeInstanceOf(ProviderUnavailableError);
        await expect(sent).rejects.not.toBeInstanceOf(AmbiguousPromptDispatchError);
        await expect(sent).rejects.toMatchObject({
          message: detail,
        });
      }
    },
  );

  test.each([409, 503])(
    "falls back and cancels oversized HTTP %s dispatch response streams",
    async (status) => {
      let cancelled = false;
      const { provider } = httpProvider(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(
                  new Uint8Array(AGENT_INTERACTION_LIMITS.maxSerializedPayloadBytes + 1),
                );
              },
              cancel() {
                cancelled = true;
              },
            }),
            { status },
          ),
      );
      const sent = provider.send("session-1", "Build it", { requestId: "request-1" });
      await expect(sent).rejects.toBeInstanceOf(ProviderUnavailableError);
      await expect(sent).rejects.not.toBeInstanceOf(AmbiguousPromptDispatchError);
      await expect(sent).rejects.toMatchObject({
        message: `claude prompt dispatch is temporarily unavailable (HTTP ${status})`,
      });
      expect(cancelled).toBe(true);
    },
  );

  test.each([409, 503])(
    "falls back to a retryable HTTP %s error when a dispatch response stream fails",
    async (status) => {
      let reads = 0;
      const { provider } = httpProvider(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (reads++ === 0) {
                  controller.enqueue(new TextEncoder().encode('{"error":"incomplete reason'));
                } else {
                  controller.error(new Error("response stream failed"));
                }
              },
            }),
            { status },
          ),
      );
      const sent = provider.send("session-1", "Build it", { requestId: "request-1" });
      await expect(sent).rejects.toBeInstanceOf(ProviderUnavailableError);
      await expect(sent).rejects.not.toBeInstanceOf(AmbiguousPromptDispatchError);
      await expect(sent).rejects.toMatchObject({
        message: `claude prompt dispatch is temporarily unavailable (HTTP ${status})`,
      });
    },
  );

  test.each([
    [
      "a transport rejection",
      cursorConnection,
      { error: "Unauthorized" },
      "cursor rejected the prompt (HTTP 401): Unauthorized",
    ],
    [
      "an unclassified Cursor rejection",
      cursorConnection,
      { error: "Sign in again" },
      "cursor rejected the prompt (HTTP 401): Sign in again",
    ],
    [
      "a Grok transport rejection",
      grokConnection,
      { error: "Unauthorized" },
      "grok rejected the prompt (HTTP 401): Unauthorized",
    ],
    ["an empty error", cursorConnection, { error: "  " }, "cursor rejected the prompt (HTTP 401)"],
  ])("keeps the HTTP envelope for %s", async (_name, connection, body, expected) => {
    const { provider } = httpProvider(() => Response.json(body, { status: 401 }), connection);

    await expect(
      provider.send("session-1", "Build it", { requestId: "request-1" }),
    ).rejects.toThrow(expected);
  });

  test.each([
    [null],
    ["ready"],
    [{ state: "future-state" }],
    [{ state: "authentication-required" }],
    [{ state: "authentication-required", message: "   " }],
  ])("rejects malformed provider readiness %#", (value) => {
    expect(normalizeProviderReadiness(value)).toBeUndefined();
  });

  test("normalizes and bounds provider readiness", () => {
    expect(normalizeProviderReadiness({ state: "ready", message: "ignored" })).toEqual({
      state: "ready",
    });
    expect(
      normalizeProviderReadiness({
        state: "authentication-required",
        message: "Sign in",
        signIn: { kind: "terminal", hint: ` ${"h".repeat(600)} `, token: "never copied" },
      }),
    ).toEqual({
      state: "authentication-required",
      message: "Sign in",
      signIn: { kind: "terminal", hint: "h".repeat(500) },
    });
    // An unknown route is dropped; the readiness it came with still stands.
    expect(
      normalizeProviderReadiness({
        state: "authentication-required",
        message: "Sign in",
        signIn: { kind: "carrier-pigeon" },
      }),
    ).toEqual({ state: "authentication-required", message: "Sign in" });
    expect(
      normalizeProviderReadiness({
        state: "authentication-required",
        message: ` ${"x".repeat(600)} `,
      }),
    ).toEqual({ state: "authentication-required", message: "x".repeat(500) });
  });

  test("keeps a bridge that was never reached out of the ambiguous bucket", async () => {
    // Bun reports both a refused connection and a failed DNS lookup this way;
    // Node/undici wraps a POSIX code on `cause`. Neither wrote a byte, so the
    // turn provably did not run and parking it for the user would be wrong.
    for (const failure of [
      Object.assign(new Error("Unable to connect."), { code: "ConnectionRefused" }),
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error("connect ECONNREFUSED"), {
          code: "ECONNREFUSED",
        }),
      }),
    ]) {
      const unreachable = httpProvider(() => {
        throw failure;
      });
      const send = unreachable.provider.send("s", "prompt", { requestId: "r" });
      await expect(send).rejects.toBeInstanceOf(ProviderUnreachableError);
      await expect(send).rejects.not.toBeInstanceOf(AmbiguousPromptDispatchError);
    }
  });

  test("keeps an aborted in-flight dispatch ambiguous", async () => {
    // The opposite case, and the reason the split has to be conservative: the
    // request was written, so the bridge may well have accepted it.
    const timedOut = httpProvider(() => {
      throw Object.assign(new Error("The operation timed out."), {
        name: "TimeoutError",
      });
    });
    await expect(timedOut.provider.send("s", "prompt", { requestId: "r" })).rejects.toBeInstanceOf(
      AmbiguousPromptDispatchError,
    );
  });

  test.each([
    ["cursor" as const, cursorConnection],
    ["grok" as const, grokConnection],
    ["pi" as const, piConnection],
  ])(
    "attaches a %s session before dispatch and tolerates older bridges",
    async (_agent, connection) => {
      const agentMcp = { url: "http://127.0.0.1:4567/mcp", token: "tab-token" };
      const attached = httpProvider(() => Response.json({ attached: true }), connection);
      await attached.provider.prepareDispatch?.("session-1", { agentMcp });
      expect(attached.requests.map((request) => [request.url, request.init.method])).toEqual([
        [`${connection.baseUrl}/session/session-1/attach`, "POST"],
      ]);
      expect(JSON.parse(String(attached.requests[0]!.init.body)).agentMcp).toEqual(agentMcp);

      // A bridge that predates the route must not fail the dispatch that follows:
      // the prompt request performs the same work and answers authoritatively.
      const older = httpProvider(() => new Response(null, { status: 404 }), connection);
      await expect(older.provider.prepareDispatch?.("session-1")).resolves.toBeUndefined();

      const busy = httpProvider(() => new Response(null, { status: 409 }), connection);
      await expect(busy.provider.prepareDispatch?.("session-1")).resolves.toBeUndefined();

      const broken = httpProvider(() => new Response(null, { status: 500 }), connection);
      await expect(broken.provider.prepareDispatch?.("session-1")).rejects.toThrow();
    },
  );

  test("does not attach agents whose prompt route has no cold start", async () => {
    for (const connection of [claudeConnection, codexConnection]) {
      const { provider, requests } = httpProvider(() => Response.json({}), connection);
      await provider.prepareDispatch?.("session-1");
      expect(requests).toEqual([]);
    }
  });

  test("authenticates Pi and preserves its model selection without forwarding staged bytes", async () => {
    const { provider, requests } = httpProvider(
      (url) =>
        url.endsWith("/session/create")
          ? Response.json({ sessionId: "pi-session" })
          : new Response(null, { status: 204 }),
      piConnection,
    );

    await provider.createSession("build", "Pi task", {
      clientSessionKey: "pipeline:pi:attempt",
      model: "openrouter/anthropic/claude-opus-4-5",
      effort: "high",
    });
    await provider.send("pi-session", "Inspect the screenshot", {
      requestId: "request-pi",
      model: "openrouter/anthropic/claude-opus-4-5",
      effort: "xhigh",
      attachments: [
        {
          type: "image",
          path: "/workspace/screenshot.png",
          filename: "screenshot.png",
          dataUrl: "data:image/png;base64,AA==",
        },
      ],
    });

    for (const request of requests) {
      expect(new Headers(request.init.headers).get("Authorization")).toBe("Bearer pi-token");
      expect(new Headers(request.init.headers).has("X-Orkestrator-Acp-Token")).toBe(false);
    }
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      title: "Pi task",
      clientSessionKey: "pipeline:pi:attempt",
      model: "openrouter/anthropic/claude-opus-4-5",
      reasoningEffort: "high",
      mode: "build",
    });
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      prompt: "Inspect the screenshot",
      requestId: "request-pi",
      attachments: [
        {
          type: "image",
          path: "/workspace/screenshot.png",
          filename: "screenshot.png",
        },
      ],
      model: "openrouter/anthropic/claude-opus-4-5",
      reasoningEffort: "xhigh",
    });
  });

  test("reads dispatch status and treats every other answer as unknown", async () => {
    const dispatched = httpProvider(() => Response.json({ dispatch: "dispatched" }));
    await expect(dispatched.provider.dispatchStatus?.("s/1", "r/1")).resolves.toBe("dispatched");
    expect(dispatched.requests[0]!.url).toBe(
      "http://claude.test/session/s%2F1/dispatch?requestId=r%2F1",
    );
    for (const pending of [true, false, undefined, "true"]) {
      const { provider } = httpProvider(() => Response.json({ dispatch: "dispatched", pending }));
      await expect(provider.dispatchStatus?.("s", "r")).resolves.toBe(
        pending === true ? "pending" : "dispatched",
      );
    }
    // The bridge retired the id after a restart: the read-only twin of a 410.
    const lost = httpProvider(() => Response.json({ dispatch: "lost" }));
    await expect(lost.provider.dispatchStatus?.("s", "r")).resolves.toBe("lost");
    // The bridge proves the id never reached it.
    const absent = httpProvider(() => Response.json({ dispatch: "absent" }));
    await expect(absent.provider.dispatchStatus?.("s", "r")).resolves.toBe("absent");

    // A bridge with no such route, an unknown session, an unparseable body and
    // an explicit `unknown` are all the same fact: no evidence it ran. A failed
    // response is never trusted, even with an assertion in its body.
    const unknown = [
      () => Response.json({ dispatch: "unknown" }),
      () => new Response(null, { status: 404 }),
      () => new Response("not json", { status: 200 }),
      () => Response.json({}),
      () => Response.json({ dispatch: "never-sent" }),
      () => new Response(JSON.stringify({ dispatch: "lost" }), { status: 500 }),
      () => new Response(JSON.stringify({ dispatch: "absent" }), { status: 500 }),
    ];
    for (const handler of unknown) {
      const { provider } = httpProvider(handler);
      await expect(provider.dispatchStatus?.("s", "r")).resolves.toBe("unknown");
    }
  });

  test("returns only the newest messages a bounded read asked for", async () => {
    const { provider, requests } = httpProvider((url) => {
      if (new URL(url).pathname.endsWith("/messages")) {
        // A bridge that predates `?limit=` ignores it and answers everything.
        return Response.json({
          messages: [{ id: "a" }, { id: "b" }, { id: "c" }],
        });
      }
      return Response.json({});
    });

    // The bound travels to the bridge, and the answer is still cut locally, so
    // a caller that asked for the newest entry never retains the whole body.
    await expect(provider.messages("session-1", { limit: 1 })).resolves.toEqual([{ id: "c" }]);
    expect(requests[0]!.url).toBe("http://claude.test/session/session-1/messages?limit=1");
    await expect(provider.messages("session-1", { limit: 2 })).resolves.toEqual([
      { id: "b" },
      { id: "c" },
    ]);
    // A limit above the transcript length is satisfied by the whole transcript.
    await expect(provider.messages("session-1", { limit: 10 })).resolves.toEqual([
      { id: "a" },
      { id: "b" },
      { id: "c" },
    ]);
    await expect(provider.messages("session-1", {})).resolves.toEqual([
      { id: "a" },
      { id: "b" },
      { id: "c" },
    ]);
    expect(requests.at(-1)!.url).toBe("http://claude.test/session/session-1/messages");
    // A nonsensical bound fails loudly, before any request, rather than
    // silently reading everything.
    const sent = requests.length;
    await expect(provider.messages("session-1", { limit: 0 })).rejects.toThrow(RangeError);
    await expect(provider.messages("session-1", { limit: -1 })).rejects.toThrow(RangeError);
    await expect(provider.messages("session-1", { limit: 1.5 })).rejects.toThrow(RangeError);
    expect(requests).toHaveLength(sent);
  });

  test("a bounded messages read takes the tail a current bridge serves", async () => {
    const { provider, requests } = httpProvider((url) => {
      const parsed = new URL(url);
      if (parsed.pathname.endsWith("/messages")) {
        const all = [{ id: "a" }, { id: "b" }, { id: "c" }];
        const limit = Number(parsed.searchParams.get("limit") ?? all.length);
        return Response.json({
          messages: all.slice(-limit),
          messageWindow: { truncated: limit < all.length },
        });
      }
      return Response.json({});
    });

    await expect(provider.messages("session-1", { limit: 2 })).resolves.toEqual([
      { id: "b" },
      { id: "c" },
    ]);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe("http://claude.test/session/session-1/messages?limit=2");
  });

  test("a bounded messages read still fails when the full wire body is oversized", async () => {
    const oversized = new Uint8Array(1);
    Object.defineProperty(oversized, "byteLength", { value: 16 * 1024 * 1024 + 1 });
    const { provider } = httpProvider(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(oversized);
              controller.close();
            },
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
    );

    // limit trims after the transport bound, so an oversized /messages body
    // cannot be hidden by asking for the newest entry only.
    await expect(provider.messages("session-1", { limit: 1 })).rejects.toThrow(
      "transcript read is oversized",
    );
  });

  test("reads status and messages, dispatches prompts, aborts, and closes sessions", async () => {
    const { provider, requests } = httpProvider((url) => {
      if (url.endsWith("/session/session%2F1")) {
        return Response.json({ status: "running" });
      }
      if (url.endsWith("/messages")) {
        return Response.json({ messages: [{ role: "assistant" }] });
      }
      if (url.endsWith("/close")) return Response.json({ closed: true, retained: true });
      return Response.json({});
    });

    await expect(provider.status("session/1")).resolves.toBe("running");
    await expect(provider.messages("session/1")).resolves.toEqual([{ role: "assistant" }]);
    await provider.send("session/1", "Build it", {
      requestId: "request-1",
      fastMode: true,
      images: [{ filename: "screen.webp", data: "AA==" }],
    });
    await provider.abort("session/1");
    await provider.closeSession!("session/1");

    expect(requests.map((request) => request.url)).toEqual([
      "http://claude.test/session/session%2F1",
      "http://claude.test/session/session%2F1/messages",
      "http://claude.test/session/session%2F1/prompt",
      "http://claude.test/session/session%2F1/abort",
      "http://claude.test/session/session%2F1/close",
    ]);
    // Close is the non-destructive route; DELETE would delete the Claude rollout.
    expect(requests[4]!.init.method).toBe("POST");
    expect(requests.some((request) => request.init.method === "DELETE")).toBe(false);
    // Every bridge validator requires `path`: the Claude route rejects the whole
    // request without one and the Codex route silently drops the entry. So a
    // base64 image is staged into the workspace and attached by path.
    expect(JSON.parse(String(requests[2]!.init.body))).toMatchObject({
      prompt: "Build it",
      requestId: "request-1",
      fastMode: true,
      permissionMode: "bypassPermissions",
      attachments: [
        {
          type: "image",
          path: "/workspace/.orkestrator/initial-prompt/screen.webp",
          filename: "screen.webp",
          dataUrl: "data:image/webp;base64,AA==",
        },
      ],
    });
  });

  test("forgets a closed Codex session's cached execution mode", async () => {
    const { provider, requests } = httpProvider((url, init) => {
      if (url.endsWith("/session/create")) return Response.json({ sessionId: "session-1" });
      if (url.endsWith("/close")) return Response.json({ closed: true, retained: true });
      if (init.method === "DELETE") return Response.json({});
      if (url.endsWith("/config")) {
        return Response.json({
          mode: "plan",
          model: "gpt-5-codex",
          modelReasoningEffort: "high",
          fastMode: false,
          durable: true,
        });
      }
      return Response.json({});
    }, codexConnection);

    await provider.createSession("review", "Review", { mode: "plan" });
    await provider.closeSession!("session-1");
    await provider.send("session-1", "Continue", { requestId: "request-1", mode: "plan" });

    expect(requests.map((request) => request.url)).toContain(
      "http://codex.test/session/session-1/config",
    );
  });

  test("projects Claude's authoritative plan mode in the interactive snapshot", async () => {
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({ status: "idle", title: "Claude's title", planMode: true });
    });

    await expect(provider.interactiveSnapshot?.("session-1")).resolves.toMatchObject({
      status: "idle",
      title: "Claude's title",
      controls: { mode: "plan" },
    });
  });

  test("projects Claude's sign-in readiness in the interactive snapshot", async () => {
    const readiness = {
      state: "authentication-required",
      message: "Claude isn't signed in. Sign in to Claude to keep working.",
      signIn: {
        kind: "terminal",
        hint: "Sign in to Claude from the sign-in card in this tab or from Settings → Claude.",
      },
    } as const;
    const read = async (body: Record<string, unknown>) => {
      const { provider } = httpProvider((url) => {
        if (url.endsWith("/messages")) return Response.json({ messages: [] });
        return Response.json({ status: "idle", ...body });
      });
      return provider.interactiveSnapshot!("session-1");
    };

    expect((await read({ readiness })).readiness).toEqual(readiness);
    // An older bridge omits it, which is unknown rather than ready.
    expect((await read({})).readiness).toBeUndefined();
  });

  test("carries Claude's turn activity only while the turn runs", async () => {
    const read = async (status: string) => {
      const { provider } = httpProvider((url) => {
        if (url.endsWith("/messages")) return Response.json({ messages: [] });
        return Response.json({ status, activity: "compacting", thinkingTokens: 1_249 });
      });
      return provider.interactiveSnapshot!("session-1");
    };

    expect((await read("running")).turnActivity).toEqual({
      compacting: true,
      thinkingTokens: 1_200,
    });
    // A leftover estimate must never decorate an idle tab.
    expect((await read("idle")).turnActivity).toBeUndefined();
  });

  test("the progressive Claude state read maps activity and clears it when idle", async () => {
    const read = (status: string) =>
      readHttpBridgeSessionState({
        agent: "claude",
        connection: claudeConnection,
        sessionId: "session-1",
        fetchImpl: Object.assign(
          async () => Response.json({ status, activity: "compacting", thinkingTokens: 1_249 }),
          { preconnect: fetch.preconnect },
        ),
      });
    expect((await read("running")).turnActivity).toEqual({
      compacting: true,
      thinkingTokens: 1_200,
    });
    expect((await read("idle")).turnActivity).toBeUndefined();
  });

  test("the progressive Pi state read shows a compaction as running and compacting", async () => {
    // Pi reports a manual compaction this way so the tab offers Stop for it.
    const read = (status: string) =>
      readHttpBridgeSessionState({
        agent: "pi",
        connection: piConnection,
        sessionId: "session-1",
        fetchImpl: Object.assign(async () => Response.json({ status, activity: "compacting" }), {
          preconnect: fetch.preconnect,
        }),
      });
    const running = await read("running");
    expect(running.phase).toBe("running");
    expect(running.turnActivity).toEqual({ compacting: true });
    expect((await read("idle")).turnActivity).toBeUndefined();
  });

  test("bounds Claude launch correlation metadata at the bridge boundary", async () => {
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({
        status: "idle",
        backgroundTasks: {
          valid: {
            status: "running",
            description: "Run validation",
            toolUseId: "tool-launch-1",
          },
          oversized: {
            status: "paused",
            toolUseId: "x".repeat(513),
          },
        },
      });
    });

    const snapshot = await provider.interactiveSnapshot!("session-1");

    expect(snapshot.backgroundTasks).toEqual([
      {
        id: "valid",
        status: "running",
        description: "Run validation",
        toolUseId: "tool-launch-1",
        cancellable: true,
      },
      {
        id: "oversized",
        status: "paused",
        cancellable: true,
      },
    ]);
  });

  test("carries a terminal task's settle position and withholds a live one's", async () => {
    /*
     * `settledAt` is the position a finished card holds in the transcript, so it
     * is the backend's answer to "where does this belong" rather than a detail.
     * A live task has no position — it belongs at the bottom until it stops —
     * and a stale edge left on one that was revived would drag its card back up
     * the conversation.
     */
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({
        status: "idle",
        backgroundTasks: {
          finished: {
            status: "completed",
            endedAt: Date.parse("2026-08-17T10:30:00.000Z"),
          },
          revived: {
            status: "running",
            endedAt: Date.parse("2026-08-17T10:00:00.000Z"),
          },
          unstamped: { status: "failed" },
        },
      });
    });

    const snapshot = await provider.interactiveSnapshot!("session-1");

    expect(snapshot.backgroundTasks).toEqual([
      {
        id: "finished",
        status: "completed",
        settledAt: "2026-08-17T10:30:00.000Z",
        cancellable: false,
      },
      { id: "revived", status: "running", cancellable: true },
      { id: "unstamped", status: "failed", cancellable: false },
    ]);
  });

  test("withholds a settle position the bridge's clock cannot express", async () => {
    /*
     * `endedAt` crosses a process boundary, so a value that is not a real epoch
     * has to be survivable: `new Date(...).toISOString()` throws on one, and
     * this runs inside snapshot normalization for every task in the session. No
     * position is the right answer anyway — the card stays in its launch row
     * rather than being placed by a number nothing vouches for.
     */
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({
        status: "idle",
        backgroundTasks: {
          "out-of-range": { status: "completed", endedAt: 1e300, startedAt: 1e300 },
          "not-a-number": { status: "completed", endedAt: Number.NaN },
          "wrong-type": {
            status: "failed",
            endedAt: "2026-08-17T10:30:00.000Z",
            startedAt: "2026-08-17T10:00:00.000Z",
          },
        },
      });
    });

    const snapshot = await provider.interactiveSnapshot!("session-1");

    expect(snapshot.backgroundTasks).toEqual([
      { id: "out-of-range", status: "completed", cancellable: false },
      { id: "not-a-number", status: "completed", cancellable: false },
      { id: "wrong-type", status: "failed", cancellable: false },
    ]);
  });

  test("carries a task's launch clock whatever its lifecycle", async () => {
    /*
     * Unlike the settle position, this is meaningful while the task runs: it is
     * the only clock the card for a task with no transcript row has of its own,
     * and a tab that resumes into a running task has the snapshot before it has
     * any row to borrow one from.
     */
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({
        status: "idle",
        backgroundTasks: {
          live: { status: "running", startedAt: Date.parse("2026-08-17T10:00:00.000Z") },
          done: {
            status: "completed",
            startedAt: Date.parse("2026-08-17T10:00:00.000Z"),
            endedAt: Date.parse("2026-08-17T10:30:00.000Z"),
          },
        },
      });
    });

    const snapshot = await provider.interactiveSnapshot!("session-1");

    expect(snapshot.backgroundTasks).toEqual([
      {
        id: "live",
        status: "running",
        startedAt: "2026-08-17T10:00:00.000Z",
        cancellable: true,
      },
      {
        id: "done",
        status: "completed",
        startedAt: "2026-08-17T10:00:00.000Z",
        settledAt: "2026-08-17T10:30:00.000Z",
        // No duration from the CLI: the distance between start and end.
        durationMs: 30 * 60 * 1000,
        cancellable: false,
      },
    ]);
  });

  test("carries how a task ended and where its output went", async () => {
    /*
     * A card whose launch row is not loaded has only the snapshot to read, so
     * without these it can say a task failed but never why. A path is passed
     * whole or not at all, and usage only when every count is readable.
     */
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({
        status: "idle",
        backgroundTasks: {
          failed: {
            status: "failed",
            error: "  exit code 1  ",
            summary: 'Background command "Check" failed with exit code 1',
            outputFile: "/tmp/claude/tasks/failed.output",
            usage: { totalTokens: 0, toolUses: 0, durationMs: 1_500 },
          },
          malformed: {
            status: "completed",
            error: 42,
            summary: "   ",
            outputFile: "/tmp/out\nput",
            usage: { totalTokens: 10, toolUses: "1", durationMs: 5 },
          },
        },
      });
    });

    const snapshot = await provider.interactiveSnapshot!("session-1");

    expect(snapshot.backgroundTasks).toEqual([
      {
        id: "failed",
        status: "failed",
        error: "exit code 1",
        summary: 'Background command "Check" failed with exit code 1',
        outputFile: "/tmp/claude/tasks/failed.output",
        usage: { totalTokens: 0, toolUses: 0, durationMs: 1_500 },
        cancellable: false,
      },
      { id: "malformed", status: "completed", cancellable: false },
    ]);
  });

  test.each([cursorConnection, piConnection])(
    "keeps quota, failure and task fields aligned across status reads ($agent)",
    async (connection) => {
      const fields = {
        error: "Quota exhausted",
        failureReason: "rate-limit",
        failedTurn: { id: "turn", occurredAt: "2026-12-01T00:00:00.000Z", retryAfterMs: 30000 },
        rateLimits: [{ label: "Requests", limit: 30, remaining: 0 }],
      };
      const { provider } = httpProvider(
        (url) =>
          Response.json(
            url.endsWith("/messages")
              ? { messages: [] }
              : {
                  status: "error",
                  revision: 1,
                  composer: {
                    models: [],
                    modes: [],
                    fastModeEnabled: null,
                    fastModeAvailable: false,
                  },
                  ...fields,
                  ...(connection.agent === "cursor"
                    ? {
                        backgroundTasks: {
                          active: { status: "running", kind: "agent", cancellable: false },
                          done: {
                            status: "completed",
                            kind: "agent",
                            durationMs: 2000,
                            cancellable: false,
                          },
                        },
                      }
                    : {}),
                },
          ),
        connection,
      );
      const full = await provider.interactiveSnapshot!("s");
      const progressive = await provider.sessionStateSnapshot!("s");
      expect(full).toMatchObject(fields);
      expect(progressive).toMatchObject(fields);
      expect(full.backgroundTasks).toEqual(progressive.backgroundTasks);
      if (connection.agent === "cursor") {
        expect(full.backgroundTasks).toEqual([
          expect.objectContaining({ id: "active", status: "running", cancellable: false }),
          expect.objectContaining({
            id: "done",
            status: "completed",
            durationMs: 2000,
            cancellable: false,
          }),
        ]);
      }
    },
  );

  test("reads the ACP snapshot as a small status plus a bounded transcript", async () => {
    /*
     * The whole-session route returned composer, runtime and the entire
     * transcript in one body, so metadata competed with messages for the same
     * byte budget and a large transcript failed the read outright. Status now
     * comes from its own small response and the messages from the bounded
     * transcript route.
     */
    const { provider, requests } = httpProvider((url) => {
      if (url.endsWith("/messages")) {
        return Response.json({
          messages: [{ id: "m-1", role: "assistant", content: "from transcript", parts: [] }],
          messageWindow: { truncated: false },
        });
      }
      return Response.json({
        status: "idle",
        revision: 7,
        composer: { models: [], modes: [], fastModeEnabled: null, fastModeAvailable: false },
        readiness: {
          state: "authentication-required",
          message: "Cursor is not signed in.",
        },
        // A status body that still carried messages must not be the source: it
        // is the transcript route that applies the byte ceiling.
        messages: [{ id: "stale", role: "assistant", content: "from status", parts: [] }],
      });
    }, cursorConnection);

    const snapshot = await provider.interactiveSnapshot!("cursor-1");

    expect(requests.map((request) => request.url).sort()).toEqual([
      "http://cursor.test/session/cursor-1/messages",
      "http://cursor.test/session/cursor-1/runtime-health",
      "http://cursor.test/session/cursor-1/status",
    ]);
    expect(snapshot.messages).toEqual([
      { id: "m-1", role: "assistant", content: "from transcript", parts: [] },
    ]);
    expect(snapshot.providerRevision).toBe(7);
    expect(snapshot.readiness).toEqual({
      state: "authentication-required",
      message: "Cursor is not signed in.",
    });
    expect(snapshot.notices).toBeUndefined();
  });

  test("keeps ACP transcript messages paired with their own status revision", async () => {
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) {
        return Response.json({
          messages: [{ id: "m-2", role: "assistant", content: "latest", parts: [] }],
          messageWindow: { truncated: false },
          status: "running",
          revision: 8,
        });
      }
      return Response.json({
        // This response was captured one revision earlier than the transcript.
        status: "idle",
        revision: 7,
        error: "stale failure",
        composer: { models: [], modes: [], fastModeEnabled: null, fastModeAvailable: false },
      });
    }, cursorConnection);

    const snapshot = await provider.interactiveSnapshot!("cursor-1");

    expect(snapshot.status).toBe("running");
    expect(snapshot.providerRevision).toBe(8);
    expect(snapshot.error).toBeUndefined();
    expect(snapshot.messages).toEqual([
      { id: "m-2", role: "assistant", content: "latest", parts: [] },
    ]);
  });

  test("advertises gzip on ACP transcript reads and still decodes the body", async () => {
    // Server-to-server fetch does not negotiate compression on its own, and the
    // transcript body is the largest thing this bridge hop ever moves.
    const { provider, requests } = httpProvider((url) => {
      if (url.endsWith("/messages")) {
        return Response.json({ messages: [], messageWindow: { truncated: false } });
      }
      return Response.json({
        status: "idle",
        revision: 1,
        composer: { models: [], modes: [], fastModeEnabled: null, fastModeAvailable: false },
      });
    }, cursorConnection);

    await provider.interactiveSnapshot!("cursor-1");

    for (const request of requests) {
      const headers = new Headers(request.init.headers);
      expect(headers.get("Accept-Encoding")).toBe("gzip");
    }
  });

  test("surfaces a warning notice when the ACP bridge truncated the transcript", async () => {
    // A silently shortened transcript reads as a complete one. The tab has to
    // be told that earlier content exists but was not transported.
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) {
        return Response.json({
          messages: [{ id: "m-9", role: "assistant", content: "tail", parts: [] }],
          messageWindow: { truncated: true, omittedMessages: 12 },
        });
      }
      return Response.json({
        status: "idle",
        revision: 3,
        composer: { models: [], modes: [], fastModeEnabled: null, fastModeAvailable: false },
      });
    }, cursorConnection);

    const snapshot = await provider.interactiveSnapshot!("cursor-1");

    expect(snapshot.notices).toEqual([
      {
        kind: "warning",
        message:
          "Earlier transcript content was omitted to stay within the 16 MiB transport limit.",
      },
    ]);
  });

  test("reports a missing ACP session without reading its transcript as content", async () => {
    const { provider } = httpProvider(
      (url) =>
        url.endsWith("/messages")
          ? Response.json({ error: "Session not found" }, { status: 404 })
          : Response.json({ error: "Session not found" }, { status: 404 }),
      cursorConnection,
    );

    const snapshot = await provider.interactiveSnapshot!("cursor-1");

    expect(snapshot).toEqual({ status: "missing", messages: [] });
  });

  test("projects Pi's bounded queue while keeping provider warnings out of tab notices", async () => {
    const queueItems = Array.from({ length: 513 }, (_, index) => ({
      id: `queued-${index}`,
      text: `Follow-up ${index}`,
      mode: "follow-up",
    }));
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) {
        return Response.json({
          messages: [],
          messageWindow: { truncated: false },
          status: "idle",
          revision: 4,
        });
      }
      if (url.endsWith("/status")) {
        return Response.json({
          status: "idle",
          revision: 4,
          composer: { models: [], modes: [], fastModeEnabled: null, fastModeAvailable: false },
        });
      }
      if (url.endsWith("/runtime-health")) {
        return Response.json({
          summary: { state: "attached" },
          notices: [{ message: "Pi rerouted the model", severity: "warning" }],
        });
      }
      if (url.endsWith("/queue")) return Response.json({ items: queueItems });
      return new Response(null, { status: 404 });
    }, piConnection);

    const snapshot = await provider.interactiveSnapshot!("pi-session");

    expect(snapshot.providerQueue?.items).toHaveLength(512);
    expect(snapshot.providerQueue?.items[0]).toEqual(queueItems[0]);
    expect(snapshot.providerQueue?.items.at(-1)).toEqual(queueItems[511]);
    expect(snapshot.runtime?.notices).toEqual([
      {
        message: "Pi rerouted the model",
        severity: "warning",
        source: "bridge",
      },
    ]);
    expect(snapshot.notices).toBeUndefined();
  });

  test("projects and updates Pi's composer, then steers the running session", async () => {
    const composer = {
      models: [
        {
          platform: "pi",
          id: "anthropic/claude-opus-4-5",
          label: "Claude Opus 4.5",
          reasoning: [{ id: "high", label: "High" }],
          defaultReasoningId: "high",
          supportsSpeed: false,
          supportsMode: false,
        },
      ],
      modes: [],
      fastModeEnabled: null,
      fastModeAvailable: false,
      selectedModelId: "anthropic/claude-opus-4-5",
      selectedReasoningId: "high",
    };
    const { provider, requests } = httpProvider((url, init) => {
      if (url.endsWith("/messages")) {
        return Response.json({
          messages: [{ id: "pi-message", role: "assistant", content: "Working", parts: [] }],
          messageWindow: { truncated: false },
          status: "running",
          revision: 12,
        });
      }
      if (url.endsWith("/status")) {
        return Response.json({ status: "running", revision: 11, title: "Pi work", composer });
      }
      if (url.endsWith("/config") && init.method === "POST") {
        return Response.json({ ...composer, selectedReasoningId: "xhigh" });
      }
      if (url.includes("/steer/dispatch")) return Response.json({ dispatch: "unknown" });
      if (url.endsWith("/steer")) return Response.json({ outcome: "applied" });
      return new Response(null, { status: 404 });
    }, piConnection);

    await expect(provider.interactiveSnapshot!("pi/session")).resolves.toMatchObject({
      status: "running",
      title: "Pi work",
      providerRevision: 12,
      messages: [{ id: "pi-message", content: "Working" }],
      composer,
    });
    await expect(
      provider.updateInteractiveControls!("pi/session", {
        modelId: "anthropic/claude-opus-4-5",
        reasoningId: "xhigh",
      }),
    ).resolves.toMatchObject({ selectedReasoningId: "xhigh" });
    await expect(provider.steerSupported!("pi/session")).resolves.toBe(true);
    await expect(
      provider.performSessionAction!("pi/session", {
        kind: "steer",
        text: "Prioritize the regression test",
        requestId: "steer-1",
        expectedRunId: "pi:generation:1",
      }),
    ).resolves.toEqual({ outcome: "applied" });

    expect(requests.map((request) => [request.url, request.init.method ?? "GET"])).toEqual(
      expect.arrayContaining([
        ["http://pi.test/session/pi%2Fsession/status", "GET"],
        ["http://pi.test/session/pi%2Fsession/messages", "GET"],
        ["http://pi.test/session/pi%2Fsession/config", "POST"],
        [
          "http://pi.test/session/pi%2Fsession/steer/dispatch?requestId=orkestrator-steer-qualification",
          "GET",
        ],
        ["http://pi.test/session/pi%2Fsession/steer", "POST"],
      ]),
    );
    expect(
      JSON.parse(String(requests.find((request) => request.url.endsWith("/config"))!.init.body)),
    ).toEqual({ modelId: "anthropic/claude-opus-4-5", reasoningId: "xhigh" });
    expect(
      JSON.parse(String(requests.find((request) => request.url.endsWith("/steer"))!.init.body)),
    ).toEqual({
      input: "Prioritize the regression test",
      requestId: "steer-1",
      expectedRunId: "pi:generation:1",
    });
  });

  test.each([
    [
      Response.json({ outcome: "applied", reading: "waiting", interrupted: true }),
      { outcome: "applied", reading: "waiting", interrupted: true },
    ],
    [
      Response.json({ outcome: "applied", reading: "waiting", interrupted: false }),
      { outcome: "applied", reading: "waiting" },
    ],
    [
      Response.json({ outcome: "applied", reading: "read", interrupted: false }),
      { outcome: "applied" },
    ],
    [Response.json({ outcome: "idle", reading: "unread" }), { outcome: "idle" }],
    [Response.json({ outcome: "mismatch", reading: "waiting" }), { outcome: "mismatch" }],
    [Response.json({ outcome: "unknown", reading: "unknown" }), { outcome: "unknown" }],
    // Nothing below says what happened, so none of it may read as a result.
    [Response.json({ outcome: "applied" }), { outcome: "unknown" }],
    [
      Response.json({ outcome: "applied", reading: "unknown", interrupted: true }),
      { outcome: "unknown" },
    ],
    [Response.json({ outcome: "applied", reading: "unread" }), { outcome: "unknown" }],
    [
      Response.json({ outcome: "applied", interrupted: true }, { status: 500 }),
      { outcome: "unknown" },
    ],
    [new Response("not json"), { outcome: "unknown" }],
    [new Error("socket closed"), { outcome: "unknown" }],
  ] as const)("interrupts for a waiting Claude steer, answer %#", async (answer, expected) => {
    const { provider, requests } = httpProvider(() => {
      if (answer instanceof Error) throw answer;
      return answer;
    }, claudeConnection);
    await expect(
      provider.interruptForWaitingSteer!("claude-session", "steer-1", "run-1"),
    ).resolves.toEqual({ ...expected, requestId: "steer-1" });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toEndWith("/session/claude-session/steer/interrupt");
    // The text is never sent: the bridge holds the one copy.
    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      requestId: "steer-1",
      expectedRunId: "run-1",
    });
  });

  test("does not qualify an older steering bridge whose no-touch route is absent", async () => {
    const { provider } = httpProvider(() => new Response(null, { status: 404 }), codexConnection);

    await expect(provider.steerSupported!("codex-session")).resolves.toBe(false);
  });

  test.each([
    [{ dispatch: "dispatched", reading: "waiting" }, "waiting"],
    [{ dispatch: "dispatched", reading: "read" }, "dispatched"],
    [{ dispatch: "dispatched", reading: "unread" }, "absent"],
    // Handed over by a bridge that has since stopped: nothing shows it arrived.
    [{ dispatch: "dispatched", reading: "unknown" }, "unknown"],
    // Read from the saved journal of a session that is not resident.
    [{ dispatch: "unknown", reading: "read" }, "dispatched"],
    [{ dispatch: "absent", reading: "unknown" }, "absent"],
    // A bridge that predates `reading`.
    [{ dispatch: "dispatched" }, "dispatched"],
  ] as const)("reads what became of a Claude steer from %j", async (body, expected) => {
    const { provider, requests } = httpProvider(() => Response.json(body), claudeConnection);
    await expect(provider.steerStatus!("claude-session", "steer-1", "run-1")).resolves.toBe(
      expected,
    );
    expect(requests.at(-1)?.url).toContain("requestId=steer-1&expectedRunId=run-1");
  });

  test("asks Claude to stop its step only for an interrupting steer, and says when one waits", async () => {
    const { provider, requests } = httpProvider(
      () => Response.json({ outcome: "applied", reading: "waiting" }),
      claudeConnection,
    );
    const steer = { kind: "steer", text: "Stop", expectedRunId: "run-1" } as const;
    await expect(
      provider.performSessionAction!("claude-session", { ...steer, requestId: "steer-1" }),
    ).resolves.toEqual({ outcome: "applied", reading: "waiting" });
    await provider.performSessionAction!("claude-session", {
      ...steer,
      requestId: "steer-2",
      interrupt: true,
    });
    const bodies = requests.map((request) => JSON.parse(String(request.init?.body)));
    expect(bodies[0]).not.toHaveProperty("interrupt");
    expect(bodies[1]).toMatchObject({ requestId: "steer-2", interrupt: true });
  });

  test.each([
    // The turn ended between the hand-over and the bridge's answer.
    [{ outcome: "applied", reading: "unread" }, { outcome: "idle" }],
    [
      { outcome: "applied", reading: "unknown" },
      { outcome: "unknown", requestId: "steer-1" },
    ],
    [{ outcome: "applied", reading: "read" }, { outcome: "applied" }],
    [{ outcome: "applied" }, { outcome: "applied" }],
    [
      { outcome: "applied", reading: "waiting", interrupted: true },
      { outcome: "applied", reading: "waiting", interrupted: true },
    ],
    // The interrupt failed or timed out: the message only waits.
    [
      { outcome: "applied", reading: "waiting", interrupted: false },
      { outcome: "applied", reading: "waiting" },
    ],
  ] as const)("reports a Claude steer answered with %j as what it is", async (body, expected) => {
    const { provider } = httpProvider(() => Response.json(body), claudeConnection);
    expect(
      await provider.performSessionAction!("claude-session", {
        kind: "steer",
        text: "Stop",
        requestId: "steer-1",
        expectedRunId: "run-1",
        interrupt: true,
      }),
    ).toEqual(expected);
  });

  test("preserves positive evidence that Pi dropped an undelivered steer", async () => {
    const { provider } = httpProvider(() => Response.json({ dispatch: "absent" }), piConnection);
    await expect(provider.steerStatus!("pi-session", "steer-dropped")).resolves.toBe("absent");
  });

  test.each([
    ["idle" as const, { outcome: "idle" as const }],
    ["mismatch" as const, { outcome: "mismatch" as const }],
  ])("preserves the Codex %s steer outcome carried by a 409", async (outcome, expected) => {
    const { provider } = httpProvider(
      () => Response.json({ outcome }, { status: 409 }),
      codexConnection,
    );

    await expect(
      provider.performSessionAction!("codex-session", {
        kind: "steer",
        text: "Keep the change narrow",
        requestId: `steer-${outcome}`,
        expectedRunId: "turn-1",
      }),
    ).resolves.toEqual(expected);
  });

  test("treats a vanished Codex steer session as an ambiguous provider failure", async () => {
    const { provider } = httpProvider(
      () => Response.json({ error: "Session not found" }, { status: 404 }),
      codexConnection,
    );

    await expect(
      provider.performSessionAction!("codex-session", {
        kind: "steer",
        text: "Keep the change narrow",
        requestId: "steer-missing",
        expectedRunId: "turn-1",
      }),
    ).rejects.toThrow("Codex steer");
  });

  test.each([
    [{ status: "idle" }, { state: "idle" as const }],
    [{ status: "running" }, { state: "unknown" as const }],
    [{ status: "running", turnId: "x".repeat(513) }, { state: "unknown" as const }],
    [
      { status: "running", turnId: "turn-1" },
      { state: "running" as const, runId: "turn-1" },
    ],
  ])("maps a steer run snapshot without inventing idleness: %j", async (status, expected) => {
    const { provider } = httpProvider(() => Response.json(status), codexConnection);
    await expect(provider.activeSteerRun!("codex-session")).resolves.toEqual(expected);
  });

  const snapshotRoutes = [
    ["claude" as const, claudeConnection, "http://claude.test/session/session%2F1"],
    ["codex" as const, codexConnection, "http://codex.test/session/session%2F1/status"],
    ["cursor" as const, cursorConnection, "http://cursor.test/session/session%2F1/status"],
    ["grok" as const, grokConnection, "http://grok.test/session/session%2F1/status"],
    ["pi" as const, piConnection, "http://pi.test/session/session%2F1/status"],
  ] as const;

  test.each(snapshotRoutes)(
    "reads the %s steer run from the snapshot route that bridge actually serves",
    async (_agent, connection, expectedUrl) => {
      // Claude has no `/status` child route. Asking for one 404s, and the 404
      // contract here is "session vanished", so a wrong path turns every steer
      // of a live Claude turn into a lost-session rejection.
      const { provider, requests } = httpProvider(
        () => Response.json({ status: "running", turnId: "turn-3" }),
        connection,
      );

      await expect(provider.activeSteerRun!("session/1")).resolves.toEqual({
        state: "running",
        runId: "turn-3",
      });
      expect(requests.map((request) => request.url)).toEqual([expectedUrl]);
    },
  );

  test.each(snapshotRoutes)(
    "observes the %s session over the same snapshot route the steer read uses",
    async (_agent, connection, expectedUrl) => {
      // `observeSession` and `activeSteerRun` share one path helper. Pin both
      // ends so a future edit made for the steer read cannot silently reroute
      // the far busier status poll.
      const { provider, requests } = httpProvider(
        () => Response.json({ status: "running" }),
        connection,
      );

      await expect(provider.status("session/1")).resolves.toBe("running");
      expect(requests.map((request) => request.url)).toEqual([expectedUrl]);
    },
  );

  test("accepts a Claude steer snapshot larger than the default payload budget", async () => {
    // Claude answers from the whole session resource, so `structuredOutput`
    // alone can dwarf the 256 KB default that the `/status` bridges live within.
    const { provider } = httpProvider(
      () =>
        Response.json({
          status: "running",
          turnId: "turn-4",
          structuredOutput: { report: "x".repeat(400 * 1024) },
        }),
      claudeConnection,
    );

    await expect(provider.activeSteerRun!("session-1")).resolves.toEqual({
      state: "running",
      runId: "turn-4",
    });
  });

  test("still rejects an oversized steer snapshot from a /status bridge", async () => {
    // The widened budget is Claude-only. Every other bridge serves a small,
    // dedicated status document, so an outsized one stays a transport fault.
    const { provider } = httpProvider(
      () =>
        Response.json({
          status: "running",
          turnId: "turn-4",
          padding: "x".repeat(400 * 1024),
        }),
      codexConnection,
    );

    await expect(provider.activeSteerRun!("session-1")).rejects.toThrow(
      "codex steer status read is oversized",
    );
  });

  test("refreshes Pi's bridge-owned model runtime before re-listing", async () => {
    const timeouts: number[] = [];
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = ((ms: number) => {
      timeouts.push(ms);
      return originalTimeout(ms);
    }) as typeof AbortSignal.timeout;
    try {
      const refreshConnection = { ...piConnection };
      delete refreshConnection.requestTimeoutMs;
      const { provider, requests } = httpProvider(
        (url) =>
          url.endsWith("/global/refresh-catalog")
            ? Response.json({ ok: true })
            : new Response(null, { status: 404 }),
        refreshConnection,
      );

      await expect(provider.refreshCatalog?.()).resolves.toBeUndefined();
      expect(requests.map((request) => [request.url, request.init.method ?? "GET"])).toContainEqual(
        ["http://pi.test/global/refresh-catalog", "POST"],
      );
      // Runtime refresh and the forced session hydration each have an
      // independent 30s bridge-side ceiling, so this explicit request must not
      // inherit the generic 30s client budget.
      expect(timeouts).toEqual([65_000]);
    } finally {
      AbortSignal.timeout = originalTimeout;
    }
  });

  test("accepts a 404 from a Pi bridge that predates the refresh route", async () => {
    // The route is newer than the bridges that may be running. Treating its
    // absence as a failure would make the picker's refresh button error against
    // an environment whose container was built before it existed, even though
    // re-listing still produces the best answer that bridge can give.
    const { provider } = httpProvider(() => new Response(null, { status: 404 }), piConnection);

    await expect(provider.refreshCatalog?.()).resolves.toBeUndefined();
  });

  test.each([
    ["a server error", () => new Response("boom", { status: 500 })],
    [
      "an unreachable bridge",
      () => {
        throw new TypeError("Unable to connect");
      },
    ],
  ])("reports %s from the Pi refresh route rather than swallowing it", async (_label, handler) => {
    // Reported, not swallowed: `refreshProjectionModels` is the one that
    // decides a failed bridge refresh must not fail the whole user-facing
    // refresh, and it can only make that call if it is told.
    const { provider } = httpProvider(handler, piConnection);

    await expect(provider.refreshCatalog?.()).rejects.toThrow();
  });

  test.each([
    ["claude" as const, claudeConnection],
    ["codex" as const, codexConnection],
    ["cursor" as const, cursorConnection],
    ["grok" as const, grokConnection],
  ])("refreshes a %s bridge catalogue", async (_agent, connection) => {
    const { provider, requests } = httpProvider(
      () => new Response(null, { status: 204 }),
      connection,
    );

    await expect(provider.refreshCatalog?.()).resolves.toBeUndefined();
    expect(requests.map((request) => [request.url, request.init.method ?? "GET"])).toEqual([
      [`${connection.baseUrl}/global/refresh-catalog`, "POST"],
    ]);
  });

  test("routes Claude background-task stop and prompt-suggestion dismissal", async () => {
    const { provider, requests } = httpProvider(() => new Response(null, { status: 204 }));

    await provider.stopBackgroundTask?.("session/1", "task/1");
    await provider.dismissSuggestedPrompt?.("session/1");

    expect(requests.map((request) => [request.url, request.init.method])).toEqual([
      ["http://claude.test/session/session%2F1/tasks/task%2F1/stop", "POST"],
      ["http://claude.test/session/session%2F1/prompt-suggestion", "DELETE"],
    ]);
  });

  test.each([
    ["claude" as const, claudeConnection],
    ["codex" as const, codexConnection],
  ])("reads %s activity from one dedicated observation request", async (_agent, connection) => {
    for (const state of ["idle", "working", "waiting", "missing"] as const) {
      const { provider, requests } = httpProvider(
        () => Response.json({ activity: state }),
        connection,
      );

      await expect(provider.activity?.("session/1")).resolves.toBe(state);
      // One request, and specifically not the tab-facing status or
      // pending-input routes: those refresh the bridge's liveness clocks, which
      // a two-second poll would use to pin every transcript in memory forever.
      expect(requests.map((request) => request.url)).toEqual([
        `${connection.baseUrl}/session/session%2F1/activity`,
      ]);
    }
  });

  test("reads bounded Codex async-question ids from the activity observation", async () => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          activity: "working",
          asyncQuestionItemIds: ["question-1", "question-1", "question-2"],
        }),
      codexConnection,
    );

    await expect(provider.observeActivity?.("session/1")).resolves.toEqual({
      state: "working",
      asyncQuestionItemIds: ["question-1", "question-2"],
    });
  });

  test("carries and validates root completion metadata", async () => {
    for (const completionPending of [true, false]) {
      const { provider } = httpProvider(
        () => Response.json({ activity: "working", readyForInput: true, completionPending }),
        claudeConnection,
      );
      await expect(provider.observeActivity?.("session-1")).resolves.toEqual({
        state: "working",
        readyForInput: true,
        completionPending,
      });
    }
    const { provider } = httpProvider(
      () => Response.json({ activity: "working", completionPending: "no" }),
      claudeConnection,
    );
    await expect(provider.observeActivity?.("session-1")).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  test("reads input readiness independently of working activity", async () => {
    const { provider } = httpProvider(
      () => Response.json({ activity: "working", readyForInput: true }),
      claudeConnection,
    );

    await expect(provider.observeActivity?.("session-1")).resolves.toEqual({
      state: "working",
      readyForInput: true,
    });
  });

  test("carries an explicit negative readiness through rather than dropping it", async () => {
    const { provider } = httpProvider(
      () => Response.json({ activity: "idle", readyForInput: false }),
      claudeConnection,
    );

    await expect(provider.observeActivity?.("session-1")).resolves.toEqual({
      state: "idle",
      readyForInput: false,
    });
  });

  test("omits readiness entirely when the bridge does not report it", async () => {
    const { provider } = httpProvider(() => Response.json({ activity: "idle" }), claudeConnection);

    await expect(provider.observeActivity?.("session-1")).resolves.toEqual({ state: "idle" });
  });

  test("rejects malformed activity readiness metadata", async () => {
    const { provider } = httpProvider(
      () => Response.json({ activity: "working", readyForInput: "yes" }),
      claudeConnection,
    );

    await expect(provider.observeActivity?.("session-1")).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  test("rejects malformed Codex activity attention metadata", async () => {
    for (const asyncQuestionItemIds of ["question-1", [""], ["x".repeat(2_049)]]) {
      const { provider } = httpProvider(
        () => Response.json({ activity: "working", asyncQuestionItemIds }),
        codexConnection,
      );
      await expect(provider.observeActivity?.("session-1")).rejects.toBeInstanceOf(
        ProviderUnavailableError,
      );
    }
  });

  test("reads an older Pi bridge's parked-approval `blocked` as waiting", async () => {
    const piConnection = { ...codexConnection, agent: "pi" as const, baseUrl: "http://pi.test" };
    const { provider } = httpProvider(() => Response.json({ activity: "blocked" }), piConnection);
    // Rejecting it failed the whole provider group — backoff, eviction and a
    // frozen indicator — at exactly the moment a person was needed.
    await expect(provider.observeActivity?.("session-1")).resolves.toEqual({ state: "waiting" });
    // The legacy token is Pi's alone: any other bridge sending it is malformed.
    const { provider: codex } = httpProvider(
      () => Response.json({ activity: "blocked" }),
      codexConnection,
    );
    await expect(codex.observeActivity?.("session-1")).rejects.toBeInstanceOf(
      ProviderUnavailableError,
    );
  });

  test.each([
    ["claude" as const, claudeConnection],
    ["codex" as const, codexConnection],
  ])("rejects a malformed %s activity snapshot", async (_agent, connection) => {
    for (const body of [{}, { activity: "busy" }, { activity: null }]) {
      const { provider } = httpProvider(() => Response.json(body), connection);
      // Coercing an unrecognized token to `idle` would retire the indicator on
      // a turn that is still running.
      await expect(provider.activity?.("session-1")).rejects.toBeInstanceOf(
        ProviderUnavailableError,
      );
    }
  });

  test.each([
    ["claude" as const, 404, false, claudeConnection],
    ["claude" as const, 400, false, claudeConnection],
    ["claude" as const, 503, true, claudeConnection],
    ["codex" as const, 404, false, codexConnection],
    ["codex" as const, 400, false, codexConnection],
    ["codex" as const, 503, true, codexConnection],
  ])(
    "surfaces a non-success %s activity read (HTTP %i)",
    async (_agent, status, isUnavailable, connection) => {
      const { provider } = httpProvider(() => new Response(null, { status }), connection);

      let caught: unknown;
      try {
        await provider.activity?.("session-1");
      } catch (error) {
        caught = error;
      }
      // 404 must throw rather than resolve to `missing`. The route reports an
      // unknown session in-band, so a 404 means the route is absent — an older
      // bridge — and resolving it as `missing` would delete a live mapping.
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof ProviderUnavailableError).toBe(isUnavailable);
    },
  );

  test("defaults sessions to build mode and accepts an explicit override", async () => {
    const { provider, requests } = httpProvider(
      () => Response.json({ sessionId: "codex-1" }),
      codexConnection,
    );

    await provider.createSession("review", "Prepare", { mode: "build" });
    await provider.createSession("review", "Discover", { mode: "plan" });
    await provider.createSession("review", "Unspecified");

    expect(requests.map((request) => JSON.parse(String(request.init.body)).mode)).toEqual([
      "build",
      "plan",
      "build",
    ]);
  });

  test("refuses base64 images when nothing can stage them", async () => {
    const { provider, requests } = httpProvider(
      () => new Response(null, { status: 204 }),
      claudeConnection,
      { stageImages: false },
    );

    // Silently dropping the image would leave a prompt that references a picture
    // the agent was never given.
    await expect(
      provider.send("session-1", "Look", {
        requestId: "request-1",
        images: [{ filename: "screen.png", data: "AA==" }],
      }),
    ).rejects.toBeInstanceOf(PromptRejectedError);
    expect(requests).toHaveLength(0);
  });

  test("forwards per-prompt Claude options ahead of the connection defaults", async () => {
    const { provider, requests } = httpProvider(() => new Response(null, { status: 204 }), {
      ...claudeConnection,
      model: "connection-model",
      effort: "low",
    });

    await provider.send("session-1", "Ship it", {
      requestId: "request-1",
      model: "prompt-model",
      effort: "high",
      subAgent: "reviewer",
      includeLocalSettings: true,
      promptSuggestions: false,
    });

    // A queued prompt carries the model, sub-agent and settings the user chose;
    // falling back to the connection default would silently change the model.
    expect(JSON.parse(String(requests[0]!.init.body))).toMatchObject({
      model: "prompt-model",
      effort: "high",
      agent: "reviewer",
      includeLocalSettings: true,
      promptSuggestions: false,
    });
  });

  test("attaches already-staged attachments without restaging them", async () => {
    const { provider, requests, staged } = httpProvider(() => new Response(null, { status: 204 }));

    await provider.send("session-1", "Review this", {
      requestId: "request-1",
      attachments: [
        {
          type: "image",
          path: "/workspace/shot.png",
          filename: "shot.png",
          dataUrl: "data:image/png;base64,AA==",
        },
      ],
    });

    expect(staged).toEqual([]);
    expect(JSON.parse(String(requests[0]!.init.body)).attachments).toEqual([
      {
        type: "image",
        path: "/workspace/shot.png",
        filename: "shot.png",
        dataUrl: "data:image/png;base64,AA==",
      },
    ]);
  });

  test("keeps queued Claude plan turns in plan permission mode", async () => {
    const { provider, requests } = httpProvider(() => new Response(null, { status: 204 }));

    await provider.send("session-1", "Inspect only", {
      requestId: "request-plan",
      mode: "plan",
      parameterValues: { permissionMode: "bypassPermissions" },
    });

    expect(JSON.parse(String(requests[0]!.init.body)).permissionMode).toBe("plan");
  });

  test("runs Claude build turns in the session's approval mode", async () => {
    const { provider, requests } = httpProvider(() => new Response(null, { status: 204 }));

    await provider.send("session-1", "Edit it", {
      requestId: "request-build",
      mode: "build",
      approvalMode: "default",
      parameterValues: { permissionMode: "bypassPermissions" },
    });
    await provider.send("session-1", "Plan it", {
      requestId: "request-plan",
      mode: "plan",
      approvalMode: "acceptEdits",
    });

    expect(JSON.parse(String(requests[0]!.init.body))).toMatchObject({
      permissionMode: "default",
      approvalMode: "default",
    });
    // A stored pre-approval-mode parameter value is never forwarded.
    expect(JSON.parse(String(requests[0]!.init.body)).parameterValues).toBeUndefined();
    // The plan turn still carries the approval mode for after the plan is accepted.
    expect(JSON.parse(String(requests[1]!.init.body))).toMatchObject({
      permissionMode: "plan",
      approvalMode: "acceptEdits",
    });
  });

  test("never forwards a stored Codex reasoning summary, which only Codex retired", async () => {
    const stored = { summary: "detailed", audit: true };
    const codex = httpProvider((url) => {
      if (url.endsWith("/session/resume")) return Response.json({ sessionId: "codex-resumed" });
      return Response.json({ status: "processing" });
    }, codexConnection);
    await codex.provider.send("codex-1", "Edit it", {
      requestId: "request-1",
      parameterValues: stored,
    });
    await codex.provider.resumeSession?.("codex-1", { parameterValues: stored });
    expect(codex.requests.map((request) => request.url)).toEqual([
      `${codexConnection.baseUrl}/session/codex-1/prompt`,
      `${codexConnection.baseUrl}/session/resume`,
    ]);
    for (const request of codex.requests) {
      expect(JSON.parse(String(request.init.body)).parameterValues).toEqual({ audit: true });
    }

    // The same id on another platform is that platform's own parameter.
    const cursor = httpProvider(() => Response.json({ status: "processing" }), cursorConnection);
    await cursor.provider.send("cursor-1", "Edit it", {
      requestId: "request-1",
      parameterValues: stored,
    });
    expect(JSON.parse(String(cursor.requests[0]!.init.body)).parameterValues).toEqual(stored);
  });

  function codexConfigBridge(current: Record<string, unknown>, durable = true) {
    return httpProvider((url, init) => {
      if (url.endsWith("/config") && init.method === "POST") {
        return Response.json({ status: "updated", durable });
      }
      if (url.endsWith("/config")) return Response.json({ ...current, durable: true });
      return new Response(null, { status: 204 });
    }, codexConnection);
  }

  test("approval-only Codex updates do not reset plan, fast mode or model configuration", async () => {
    const { provider, requests } = codexConfigBridge({
      model: "gpt-held",
      modelReasoningEffort: "high",
      mode: "plan",
      fastMode: true,
    });
    await provider.updateInteractiveControls!("codex-1", { approvalMode: "untrusted" });
    expect(requests).toHaveLength(0);
    await provider.updateInteractiveControls!("codex-1", {
      fastMode: false,
      approvalMode: "on-request",
    });
    // The bridge's `/config` replaces the whole config, so the rest is restated.
    expect(requests.map(({ init }) => init.method ?? "GET")).toEqual(["GET", "POST"]);
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      model: "gpt-held",
      modelReasoningEffort: "high",
      mode: "plan",
      fastMode: false,
    });
  });

  test("a report policy sync requires durable Codex confirmation", async () => {
    const policy = {
      id: "interactive-host",
      sandbox: "provider",
      approvals: "auto-approve",
      projectResources: false,
      networkAccess: "full",
    } as const;
    const durable = codexConfigBridge({});
    await durable.provider.synchronizeBugReportSessionPolicy!("report-thread", policy);
    expect(durable.requests).toHaveLength(1);
    expect(JSON.parse(String(durable.requests[0]!.init.body))).toEqual({ policy });

    const memoryOnly = codexConfigBridge({}, false);
    await expect(
      memoryOnly.provider.synchronizeBugReportSessionPolicy!("report-thread", policy),
    ).rejects.toThrow("could not save");
  });

  test("a Codex model pick keeps Plan mode and fast mode and drops the old model's effort", async () => {
    const { provider, requests } = codexConfigBridge({
      model: "gpt-old",
      modelReasoningEffort: "xhigh",
      mode: "plan",
      fastMode: true,
    });
    await provider.updateInteractiveControls!("codex-1", { modelId: "gpt-new" });
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({
      model: "gpt-new",
      mode: "plan",
      fastMode: true,
    });

    await provider.updateInteractiveControls!("codex-1", {
      modelId: "gpt-new",
      reasoningId: "low",
    });
    expect(JSON.parse(String(requests[3]!.init.body))).toEqual({
      model: "gpt-new",
      modelReasoningEffort: "low",
      mode: "plan",
      fastMode: true,
    });
  });

  test("a Codex config update the bridge cannot apply now is retryable", async () => {
    const { provider } = httpProvider((url, init) => {
      if (url.endsWith("/config") && init.method === "POST") {
        return Response.json({ error: "running" }, { status: 409 });
      }
      return Response.json({ mode: "build", fastMode: false, durable: true });
    }, codexConnection);
    await expect(
      provider.updateInteractiveControls!("codex-1", { modelId: "gpt-new" }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  test.each([
    "read-404",
    "read-409",
    "read-503",
    "read-429",
    "read-malformed",
    "read-null",
    "read-invalid-json",
    "post-503",
    "post-non-durable",
    "post-malformed",
  ])("failed Codex config updates invalidate cached mode (%s)", async (failure) => {
    let failing = true;
    const { provider, requests } = httpProvider((url, init) => {
      if (url.endsWith("/create")) return Response.json({ sessionId: "codex-1" });
      if (url.endsWith("/config")) {
        if (failing) {
          const phase = init.method === "POST" ? "post" : "read";
          if (failure.startsWith(`${phase}-`)) {
            const outcome = failure.slice(phase.length + 1);
            if (/^\d+$/.test(outcome)) return new Response(null, { status: Number(outcome) });
            if (outcome === "non-durable") return Response.json({ durable: false });
            if (outcome === "null") return Response.json(null);
            if (outcome === "invalid-json") return new Response("{");
            return Response.json({ mode: "unknown", fastMode: false });
          }
        }
        if (init.method === "POST") return Response.json({ durable: true });
        return Response.json({ model: "gpt-held", mode: "build", fastMode: false, durable: true });
      }
      return new Response(null, { status: 204 });
    }, codexConnection);
    await provider.createSession("plan", "Inspect");
    const update = provider.updateInteractiveControls!("codex-1", { modelId: "gpt-new" });
    if (/\d+$/.test(failure) || failure === "post-non-durable" || failure === "post-malformed") {
      await expect(update).rejects.toBeInstanceOf(ProviderUnavailableError);
    } else {
      await expect(update).rejects.toThrow();
    }
    if (failure.startsWith("read-")) {
      expect(
        requests.filter(({ url, init }) => url.endsWith("/config") && init.method === "POST"),
      ).toHaveLength(0);
    }
    failing = false;
    const offset = requests.length;
    await provider.send("codex-1", "Inspect", { requestId: "r1", mode: "plan" });
    expect(
      requests.slice(offset).map(({ url, init }) => [url.split("/").at(-1), init.method ?? "GET"]),
    ).toEqual([
      ["config", "GET"],
      ["config", "POST"],
      ["prompt", "POST"],
    ]);
    expect(JSON.parse(String(requests[offset + 1]!.init.body)).mode).toBe("plan");
  });

  test("a durable Codex mode update spares the next send a reconciliation", async () => {
    const { provider, requests } = codexConfigBridge({ mode: "build", fastMode: false });
    await provider.updateInteractiveControls!("codex-1", { mode: "plan" });
    await provider.send("codex-1", "Inspect", { requestId: "request-1", mode: "plan" });
    expect(requests.map(({ url, init }) => [url.split("/").at(-1), init.method ?? "GET"])).toEqual([
      ["config", "GET"],
      ["config", "POST"],
      ["prompt", "POST"],
    ]);
  });

  test("forwards the Codex approval mode with each prompt", async () => {
    const { provider, requests } = httpProvider(
      () => Response.json({ status: "processing" }),
      codexConnection,
    );

    await provider.send("codex-1", "Edit it", {
      requestId: "request-1",
      approvalMode: "auto-review",
    });

    expect(JSON.parse(String(requests[0]!.init.body)).approvalMode).toBe("auto-review");
  });

  test("rejects malformed session creation responses", async () => {
    const { provider } = httpProvider(() => Response.json({}));
    await expect(provider.createSession("build", "Build task")).rejects.toThrow(
      "malformed session",
    );
  });

  test("forwards session idempotency and per-session codex model settings", async () => {
    const { provider, requests } = httpProvider(
      () => Response.json({ sessionId: "codex-1" }),
      codexConnection,
    );

    await provider.createSession("build", "Build task", {
      clientSessionKey: "pipeline:task:attempt",
      model: "gpt-override",
      effort: "medium",
    });

    expect(JSON.parse(String(requests[0]!.init.body))).toEqual({
      title: "Build task",
      model: "gpt-override",
      modelReasoningEffort: "medium",
      mode: "build",
      clientSessionKey: "pipeline:task:attempt",
    });
  });

  test("forwards an HTTP structured schema and omits an empty attachment list", async () => {
    const { provider, requests } = httpProvider(() => new Response(null, { status: 204 }));
    const schema = { type: "object", properties: {} } as const;

    await provider.send("session-1", "Review it", {
      requestId: "request-1",
      schema,
    });

    const body = JSON.parse(String(requests[0]!.init.body));
    expect(body.outputSchema).toEqual(schema);
    expect(body.attachments).toBeUndefined();
  });

  test("maps every valid HTTP status and malformed status to the provider contract", async () => {
    for (const [wireStatus, expected] of [
      ["running", "running"],
      ["idle", "idle"],
      ["error", "error"],
      ["unknown", "error"],
      [undefined, "error"],
    ] as const) {
      const { provider } = httpProvider(() => Response.json({ status: wireStatus }));
      await expect(provider.status("session-1")).resolves.toBe(expected);
    }
  });

  test("flags an idle session whose turn was released to live background tasks", async () => {
    const observe = async (backgroundTasks: unknown, status = "idle") => {
      const { provider } = httpProvider(() => Response.json({ status, backgroundTasks }));
      return provider.observeSession!("session-1");
    };

    await expect(
      observe({ "task-1": { status: "running" }, "task-2": { status: "completed" } }),
    ).resolves.toMatchObject({ status: "idle", backgroundWorkLive: true });
    await expect(observe({ "task-1": { status: "paused" } })).resolves.toMatchObject({
      backgroundWorkLive: true,
    });
    for (const settled of [{ "task-1": { status: "completed" } }, {}, undefined]) {
      expect((await observe(settled)).backgroundWorkLive).toBeUndefined();
    }
    expect(
      (await observe({ "task-1": { status: "running" } }, "running")).backgroundWorkLive,
    ).toBeUndefined();
  });

  test("carries a read-only turn's missing command sandbox, bounded (todo 0190 (retired))", async () => {
    const observe = async (readOnlyCommandSandbox: unknown, status = "idle") => {
      const { provider } = httpProvider(() => Response.json({ status, readOnlyCommandSandbox }));
      return provider.observeSession!("session-1");
    };
    const reason = "Claude's command sandbox cannot run commands on this host: bwrap is missing.";
    for (const status of ["running", "idle"]) {
      expect(await observe({ state: "off", reason }, status)).toMatchObject({
        status,
        commandSandboxOff: reason,
      });
    }
    const long = (await observe({ state: "off", reason: "x".repeat(5_000) })).commandSandboxOff;
    expect(long).toHaveLength(READ_ONLY_COMMAND_SANDBOX_REASON_MAX_CHARS);
    expect(long?.endsWith("…")).toBe(true);
    // An older bridge, or any other shape, says nothing.
    for (const malformed of [
      undefined,
      { state: "on", reason },
      { state: "off" },
      { state: "off", reason: "  " },
      "off",
    ]) {
      expect((await observe(malformed)).commandSandboxOff).toBeUndefined();
    }
  });

  test("keeps only the matching retained continuation unsettled", async () => {
    const { provider } = httpProvider(() =>
      Response.json({ status: "idle", retainedContinuationRequestIds: ["request-1"] }),
    );
    expect((await readProviderStatus(provider, "session-1", "request-1")).backgroundWorkLive).toBe(
      true,
    );
    expect(
      (await readProviderStatus(provider, "session-1", "another-request")).backgroundWorkLive,
    ).toBeUndefined();
  });

  test("preserves the bridge failure detail from an errored session", async () => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          status: "error",
          error: "stream disconnected before completion",
        }),
      codexConnection,
    );

    await expect(provider.status("session-1")).rejects.toThrow(
      "The codex session failed: stream disconnected before completion",
    );
  });

  test("preserves the session failure detail from the claude session route", async () => {
    const { provider } = httpProvider(() =>
      Response.json({
        status: "error",
        error: "claude declined mid-turn",
      }),
    );

    await expect(provider.status("session-1")).rejects.toThrow(
      "The claude session failed: claude declined mid-turn",
    );
  });

  test("readProviderStatus reports a failed turn as data instead of a throw", async () => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          status: "error",
          error: "Selected model is at capacity. Please try a different model.",
        }),
      codexConnection,
    );

    await expect(readProviderStatus(provider, "session-1")).resolves.toEqual({
      status: "error",
      error: "Selected model is at capacity. Please try a different model.",
    });
  });

  test("readProviderStatus carries a restart interruption beside the failure", async () => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          status: "error",
          phase: "failed",
          error: "Codex restarted before this turn finished.",
          interruption: "restart",
        }),
      codexConnection,
    );

    await expect(readProviderStatus(provider, "session-1")).resolves.toEqual({
      status: "error",
      error: "Codex restarted before this turn finished.",
      interruption: "restart",
    });
  });

  test("carries a restart interruption from the claude session route", async () => {
    const { provider, requests } = httpProvider(() =>
      Response.json({
        id: "session-1",
        status: "error",
        error: "Claude restarted before this turn finished.",
        interruption: "restart",
        retainedContinuationRequestIds: [],
      }),
    );

    await expect(readProviderStatus(provider, "session-1")).resolves.toEqual({
      status: "error",
      error: "Claude restarted before this turn finished.",
      interruption: "restart",
    });
    // Claude's snapshot is the session resource itself, not a `/status` route.
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/session/session-1",
    ]);
  });

  test("a restart notice about an earlier request is not the watched request's outcome", async () => {
    const body = { current: {} as Record<string, unknown> };
    // What the bridge's dispatch journal says about the continuation.
    let continuation = "dispatched";
    let pending = true;
    const { provider } = httpProvider(
      (url) =>
        new URL(url).pathname.endsWith("/dispatch")
          ? Response.json({ dispatch: continuation, pending })
          : Response.json(body.current),
      codexConnection,
    );
    body.current = {
      status: "error",
      error: "Codex restarted before this turn finished.",
      interruption: "restart",
      interruptedRequestId: "original",
    };

    // The interrupted request itself, and a caller watching no request, see it.
    await expect(readProviderStatus(provider, "session-1", "original")).resolves.toEqual({
      status: "error",
      error: "Codex restarted before this turn finished.",
      interruption: "restart",
      interruptedRequestId: "original",
    });
    expect((await readProviderStatus(provider, "session-1")).interruption).toBe("restart");
    // The continuation that replaced it was accepted and has not started yet.
    await expect(readProviderStatus(provider, "session-1", "continuation")).resolves.toEqual({
      status: "idle",
      turnSettled: false,
    });
    // Without a detail the bridge's notice arrives as data, and reads the same.
    body.current = { status: "error", interruption: "restart", interruptedRequestId: "original" };
    await expect(readProviderStatus(provider, "session-1", "continuation")).resolves.toEqual({
      status: "idle",
      turnSettled: false,
    });
    // A provider that no longer holds the continuation (it restarted, and the
    // name may be stale) gets no benefit of the doubt.
    body.current = {
      status: "error",
      error: "restarted",
      interruption: "restart",
      interruptedRequestId: "original",
    };
    for (const answer of ["unknown", "lost"]) {
      continuation = answer;
      expect((await readProviderStatus(provider, "session-1", "continuation")).status).toBe(
        "error",
      );
    }
    continuation = "dispatched";
    // A finished watched request cannot hide a later request's restart.
    pending = false;
    expect(await readProviderStatus(provider, "session-1", "continuation")).toEqual({
      status: "error",
      error: "restarted",
      interruption: "restart",
      interruptedRequestId: "original",
    });
    pending = true;
    // A bridge that predates the field: the notice is taken at face value.
    body.current = { status: "error", error: "restarted", interruption: "restart" };
    expect((await readProviderStatus(provider, "session-1", "continuation")).status).toBe("error");
    // An unbounded or non-string id names nothing.
    for (const interruptedRequestId of ["x".repeat(513), 42, ""]) {
      body.current = {
        status: "error",
        error: "restarted",
        interruption: "restart",
        interruptedRequestId,
      };
      expect(await readProviderStatus(provider, "session-1", "continuation")).toEqual({
        status: "error",
        error: "restarted",
        interruption: "restart",
      });
    }
  });

  test.each([claudeConnection, codexConnection])(
    "a finished watched request retains a later restart from $agent",
    async (connection) => {
      for (const pending of [false, undefined]) {
        for (const error of ["later turn interrupted", undefined]) {
          const observation = {
            status: "error",
            interruption: "restart",
            interruptedRequestId: "later-request",
            ...(error ? { error } : {}),
          } as const;
          const { provider, requests } = httpProvider(
            (url) =>
              new URL(url).pathname.endsWith("/dispatch")
                ? Response.json({ dispatch: "dispatched", pending })
                : Response.json(observation),
            connection,
          );

          expect(await readProviderStatus(provider, "session-1", "finished-request")).toEqual(
            observation,
          );
          const dispatchReads = requests.filter((request) =>
            new URL(request.url).pathname.endsWith("/dispatch"),
          );
          expect(dispatchReads).toHaveLength(1);
          expect(new URL(dispatchReads[0]!.url).searchParams.get("requestId")).toBe(
            "finished-request",
          );
        }
      }
    },
  );

  test("ignores an interruption the backend does not know, or one without a failure", async () => {
    const body = { current: {} as Record<string, unknown> };
    const { provider } = httpProvider(() => Response.json(body.current), codexConnection);

    body.current = { status: "error", error: "stopped", interruption: "network" };
    expect((await readProviderStatus(provider, "session-1")).interruption).toBeUndefined();
    body.current = { status: "idle", interruption: "restart" };
    expect((await readProviderStatus(provider, "session-1")).interruption).toBeUndefined();
    // A failure with no detail still reports the interruption as data.
    body.current = { status: "error", interruption: "restart" };
    expect(await provider.observeSession!("session-1")).toEqual({
      status: "error",
      interruption: "restart",
    });
  });

  test.each([
    ["claude" as const, claudeConnection, "http://claude.test/session/session-1"],
    ["codex" as const, codexConnection, "http://codex.test/session/session-1/status"],
    ["cursor" as const, cursorConnection, "http://cursor.test/session/session-1/status"],
    ["grok" as const, grokConnection, "http://grok.test/session/session-1/status"],
  ])("reads %s status and cumulative usage in one request", async (_agent, connection, url) => {
    const { provider, requests } = httpProvider(
      () =>
        Response.json({
          status: "running",
          contextUsage: { usedTokens: 7_000, sessionTokens: 12_345 },
        }),
      connection,
    );

    await expect(readProviderStatus(provider, "session-1")).resolves.toMatchObject({
      status: "running",
      contextUsage: { usedTokens: 7_000, sessionTokens: 12_345 },
    });
    expect(requests.map((request) => request.url)).toEqual([url]);
  });

  test("a bridge on the previous account cannot update the active usage card", async () => {
    const planUsage = new PlanUsageState();
    planUsage.setActiveAccount("claude", "account-b");
    const providerOn = (accountId: string, usedPercent: number) =>
      new HttpBridgeProvider(
        { ...claudeConnection, accountId },
        (async () =>
          Response.json({
            status: "running",
            contextUsage: {
              usedTokens: 1,
              account: [{ window: "five_hour", usedPercent }],
            },
          })) as unknown as typeof fetch,
        undefined,
        undefined,
        planUsage,
      );
    await readProviderStatus(providerOn("account-a", 99), "session-1");
    expect(planUsage.cache.peek("claude")).toBeUndefined();

    await readProviderStatus(providerOn("account-b", 5), "session-1");
    expect(planUsage.cache.peek("claude")?.windows[0]?.usedPercent).toBe(5);
  });

  test("does not expose occupancy-only bridge usage as cumulative consumption", async () => {
    const cursor = httpProvider(
      () => Response.json({ status: "idle", contextUsage: { usedTokens: 8_000 } }),
      cursorConnection,
    );
    await expect(readProviderStatus(cursor.provider, "session-1")).resolves.toEqual({
      status: "idle",
      usagePending: true,
    });

    const pi = httpProvider(
      () => Response.json({ status: "idle", contextUsage: { usedTokens: 8_000 } }),
      piConnection,
    );
    await expect(readProviderStatus(pi.provider, "session-1")).resolves.toEqual({
      status: "idle",
    });
  });

  test("returns missing or usage-free observations without inventing usage", async () => {
    const missing = httpProvider(() => new Response(null, { status: 404 }), codexConnection);
    await expect(readProviderStatus(missing.provider, "session-1")).resolves.toEqual({
      status: "missing",
    });

    const noUsage = httpProvider(() => Response.json({ status: "running" }), codexConnection);
    await expect(readProviderStatus(noUsage.provider, "session-1")).resolves.toEqual({
      status: "running",
    });
  });

  test("bounds and validates the combined status observation", async () => {
    const malformed = httpProvider(() => new Response("not json"), codexConnection);
    await expect(readProviderStatus(malformed.provider, "session-1")).rejects.toThrow(
      "codex status read is malformed",
    );

    const oversized = httpProvider(
      () => new Response("x".repeat(16 * 1024 * 1024 + 1)),
      codexConnection,
    );
    await expect(readProviderStatus(oversized.provider, "session-1")).rejects.toThrow(
      "codex status read is oversized",
    );
  });

  test("readProviderStatus still rejects a transport fault", async () => {
    const { provider } = httpProvider(() => new Response("boom", { status: 500 }), codexConnection);

    await expect(readProviderStatus(provider, "session-1")).rejects.toThrow();
  });

  test("falls back to a plain error status when the session failure detail is empty", async () => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          status: "error",
          error: "   ",
        }),
      codexConnection,
    );

    await expect(provider.status("session-1")).resolves.toBe("error");
  });

  test("maps missing and malformed HTTP transcripts to an empty list", async () => {
    const missing = httpProvider(() => new Response(null, { status: 404 }));
    await expect(missing.provider.messages("session-1")).resolves.toEqual([]);

    const malformed = httpProvider(() => Response.json({ messages: "invalid" }));
    await expect(malformed.provider.messages("session-1")).resolves.toEqual([]);
  });

  test("returns successful structured output and escapes its request id", async () => {
    const result = {
      ok: true,
      provider: "claude",
      requestId: "request/1",
      value: { complete: true },
    } as const;
    const { provider, requests } = httpProvider(() => Response.json({ structuredOutput: result }));

    await expect(provider.structured("session/1", "request/1")).resolves.toEqual(result);
    expect(requests[0]!.url).toBe(
      "http://claude.test/session/session%2F1/structured-output?requestId=request%2F1",
    );
  });

  test("aborts a bridge request after the configured deadline", async () => {
    const { provider } = httpProvider(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        }),
    );

    await expect(provider.status("session-1")).rejects.toBeInstanceOf(ProviderUnavailableError);
  });
});

test("forwards an explicit read-only tool policy on creation and every review turn", async () => {
  for (const connection of [cursorConnection, grokConnection, piConnection]) {
    const { provider, requests } = httpProvider(
      () => Response.json({ sessionId: "review-session" }),
      connection,
    );
    await provider.createSession("review", "Review", { mode: "plan", readOnly: true });
    await provider.send("review-session", "Read the package", {
      requestId: "review-1",
      mode: "plan",
      readOnly: true,
    });
    expect(requests.map((request) => JSON.parse(String(request.init.body)).readOnly)).toEqual([
      true,
      true,
    ]);
    await provider.send("review-session", "Implement the fixes", {
      requestId: "fix-1",
      mode: "build",
    });
    expect(JSON.parse(String(requests.at(-1)!.init.body)).readOnly).toBe(false);
  }
});

test("sends a read-only build turn without provider plan semantics", async () => {
  for (const connection of [claudeConnection, codexConnection, cursorConnection, grokConnection]) {
    const { provider, requests } = httpProvider(
      () => Response.json({ sessionId: "review-session" }),
      connection,
    );
    await provider.createSession("review", "Review", { mode: "build" });
    await provider.send("review-session", "Read the package", {
      requestId: "review-1",
      mode: "build",
      readOnly: true,
    });
    const prompt = JSON.parse(String(requests.at(-1)!.init.body));
    expect(prompt).toMatchObject({ readOnly: true });
    if (connection.agent === "claude") expect(prompt.permissionMode).toBe("dontAsk");
    expect(prompt.permissionMode).not.toBe("plan");
  }
});

describe("HTTP bridge progressive transcript", () => {
  const transcriptOptions = { limit: 100, targetBytes: 512 * 1024 };

  test("a /transcript 404 is a missing session and never reads /messages", async () => {
    for (const representation of [undefined, "summary" as const]) {
      const { provider, requests } = httpProvider(
        () => new Response("", { status: 404 }),
        codexConnection,
      );
      const snapshot = await provider.transcriptSnapshot!("session-1", {
        ...transcriptOptions,
        ...(representation ? { representation } : {}),
      });
      if ("unchanged" in snapshot) throw new Error("expected a snapshot");
      expect(snapshot).toMatchObject({ messages: [], complete: true, freshness: "current" });
      expect(requests.some((request) => request.url.includes("/messages"))).toBe(false);
    }
  });

  test("a /transcript 405 fails the read instead of reading /messages", async () => {
    for (const representation of [undefined, "summary" as const]) {
      const { provider, requests } = httpProvider(
        (url) =>
          url.includes("/transcript")
            ? new Response("", { status: 405 })
            : Response.json({ messages: [{ id: "m1", content: "legacy", parts: [] }] }),
        codexConnection,
      );
      await expect(
        provider.transcriptSnapshot!("session-1", {
          ...transcriptOptions,
          ...(representation ? { representation } : {}),
        }),
      ).rejects.toThrow("predates the transcript route");
      expect(requests.some((request) => request.url.includes("/messages"))).toBe(false);
    }
  });

  test("answers unchanged from the bridge's conditional token", async () => {
    const { provider, requests } = httpProvider(
      () => Response.json({ version: 1, status: "unchanged", token: "bt1.abc" }),
      codexConnection,
    );

    const snapshot = await provider.transcriptSnapshot!("session-1", {
      ...transcriptOptions,
      knownSourceToken: "bt1.abc",
    });
    expect(snapshot).toEqual({ unchanged: true, sourceToken: "bt1.abc" });
    expect(requests[0]!.url).toContain("knownToken=bt1.abc");
  });

  test("binds the source generation and content epoch into the history epoch", async () => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          version: 1,
          status: "snapshot",
          token: "bt1.def",
          value: {
            messages: [{ id: "m1", content: "hello", parts: [] }],
            startIndex: 3,
            messageWindow: { truncated: true, omittedParts: 7 },
            complete: true,
            generation: 4,
            contentEpoch: 2,
            revision: 9,
            title: "  Titled  ",
            freshness: "cached",
          },
        }),
      codexConnection,
    );

    const snapshot = await provider.transcriptSnapshot!("session-1", transcriptOptions);
    if ("unchanged" in snapshot) throw new Error("expected a snapshot");
    expect(snapshot.historyEpoch).toBe("4:2");
    expect(snapshot.historyStartIndex).toBe(3);
    expect(snapshot.omittedParts).toBe(7);
    expect(snapshot.sourceToken).toBe("bt1.def");
    expect(snapshot.title).toBe("Titled");
    expect(snapshot.revision).toBe(9);
    expect(snapshot.freshness).toBe("cached");
  });

  test.each([
    { name: "a missing message window", value: undefined },
    { name: "zero omitted parts", value: { omittedParts: 0 } },
    { name: "fractional omitted parts", value: { omittedParts: 1.5 } },
    { name: "non-numeric omitted parts", value: { omittedParts: "1" } },
  ])("leaves omittedParts unset for $name", async ({ value }) => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          version: 1,
          status: "snapshot",
          token: "bt1.no-omission",
          value: {
            messages: [{ id: "m1", content: "hello", parts: [] }],
            ...(value === undefined ? {} : { messageWindow: value }),
            complete: false,
            generation: 1,
            contentEpoch: 1,
          },
        }),
      codexConnection,
    );

    const snapshot = await provider.transcriptSnapshot!("session-1", transcriptOptions);
    if ("unchanged" in snapshot) throw new Error("expected a snapshot");
    expect(snapshot.omittedParts).toBeUndefined();
  });

  test.each([
    {
      name: "a byte trim",
      value: { truncated: true, truncationReason: "bytes", omittedMessages: 19 },
      expected: 19,
    },
    {
      name: "a count trim",
      value: { truncated: true, truncationReason: "count", omittedMessages: 19 },
      expected: undefined,
    },
    {
      name: "a byte trim without whole messages",
      value: { truncated: true, truncationReason: "bytes", omittedParts: 3 },
      expected: undefined,
    },
    {
      name: "a malformed count",
      value: { truncated: true, truncationReason: "bytes", omittedMessages: "19" },
      expected: undefined,
    },
  ])("reads byte-omitted messages from $name", async ({ value, expected }) => {
    const { provider } = httpProvider(
      () =>
        Response.json({
          version: 1,
          status: "snapshot",
          token: "bt1.byte-omitted",
          value: {
            messages: [{ id: "m1", content: "hello", parts: [] }],
            startIndex: 19,
            messageWindow: value,
            complete: false,
            generation: 1,
            contentEpoch: 1,
          },
        }),
      codexConnection,
    );

    const snapshot = await provider.transcriptSnapshot!("session-1", transcriptOptions);
    if ("unchanged" in snapshot) throw new Error("expected a snapshot");
    expect(snapshot.byteOmittedMessages).toBe(expected);
  });

  test("rejects a malformed transcript envelope instead of showing an empty tab", async () => {
    for (const body of [
      { version: 1, status: "snapshot" },
      { version: 1, status: "snapshot", token: "bt1.x", value: { messages: "not-an-array" } },
      { version: 1, status: "unchanged" },
    ]) {
      const { provider } = httpProvider(() => Response.json(body), codexConnection);
      await expect(provider.transcriptSnapshot!("session-1", transcriptOptions)).rejects.toThrow(
        ProviderUnavailableError,
      );
    }
  });

  test("reports a missing session state without failing the read", async () => {
    const { provider } = httpProvider(() => new Response("", { status: 404 }), codexConnection);
    await expect(provider.sessionStateSnapshot!("session-1")).resolves.toEqual({
      status: "missing",
    });
  });

  test("carries phase, policy and interaction kinds without a transcript", async () => {
    const { provider, requests } = httpProvider((url) => {
      if (url.includes("/config")) return Response.json({ model: "gpt-5.5", mode: "plan" });
      return Response.json({
        status: "running",
        phase: "running",
        threadId: "thread-1",
        title: "Session title",
        messageRevision: 12,
        capabilities: { interactions: { kinds: ["question", 42] } },
        policy: { readOnly: true },
      });
    }, codexConnection);

    const state = await provider.sessionStateSnapshot!("session-1");
    expect(state).toMatchObject({
      status: "running",
      phase: "running",
      title: "Session title",
      providerRevision: 12,
      resumableSessionId: "thread-1",
      interactionKinds: ["question"],
      controls: { modelId: "gpt-5.5", mode: "plan" },
    });
    // A state read must never touch the transcript surface: that route is a
    // liveness touch on some bridges and is the slow path this split avoids.
    expect(requests.every((request) => !request.url.includes("/messages"))).toBe(true);
    expect(state).not.toHaveProperty("messages");
  });

  test("progressive Codex state retains the applied project-trust policy from config", async () => {
    const policy: import("@orkestrator/protocol/native-agent").NativeAgentExecutionPolicy = {
      id: "interactive-host",
      sandbox: "none",
      approvals: "auto-approve",
      projectResources: true,
      networkAccess: "full",
      note: "Codex loads a trusted project's own configuration, including its MCP servers and hooks, whatever this session's policy says.",
    };
    const { provider } = httpProvider(
      (url) => Response.json(url.includes("/config") ? { policy } : { status: "idle" }),
      codexConnection,
    );
    expect((await provider.sessionStateSnapshot!("session-1")).policy).toEqual(policy);
  });

  test("prefers an explicit resumable identity and drops invalid identities", async () => {
    for (const [resumableSessionId, expected] of [
      ["  external-session  ", "external-session"],
      ["   ", undefined],
      [42, undefined],
    ] as const) {
      const { provider } = httpProvider(
        () =>
          Response.json({
            status: "idle",
            threadId: "codex-thread",
            resumableSessionId,
          }),
        codexConnection,
      );

      const state = await provider.sessionStateSnapshot!("session-1");
      expect(state.resumableSessionId).toBe(expected ?? "codex-thread");
    }
  });

  test("carries runtime error advisories in transcript-free session state", async () => {
    const { provider, requests } = httpProvider((url) => {
      if (url.endsWith("/runtime-health")) {
        return Response.json({
          summary: {},
          notices: [
            {
              id: "mcp:session-1:github",
              message: "github MCP failed to start",
              severity: "error",
              source: "provider",
            },
          ],
        });
      }
      if (url.endsWith("/config")) return Response.json({ model: "gpt-5.5" });
      return Response.json({ status: "idle" });
    }, codexConnection);

    const state = await provider.sessionStateSnapshot!("session-1");
    expect(state.runtimeHealthAuthoritative).toBe(true);
    expect(state.notices).toEqual([
      {
        kind: "advisory",
        message: "github MCP failed to start",
        occurrenceId: "mcp:session-1:github",
        severity: "error",
      },
    ]);
    expect(requests.some((request) => request.url.endsWith("/runtime-health"))).toBe(true);
    expect(requests.every((request) => !request.url.includes("/messages"))).toBe(true);
  });

  test("carries a Codex sign-out as prompt-admission readiness", async () => {
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/config")) return Response.json({ model: "gpt-5.5" });
      return Response.json({
        status: "idle",
        readiness: {
          state: "authentication-required",
          message: "You've been signed out of Codex. Sign in again to keep working.",
        },
      });
    }, codexConnection);

    const state = await provider.sessionStateSnapshot!("session-1");
    expect(state.readiness).toEqual({
      state: "authentication-required",
      message: "You've been signed out of Codex. Sign in again to keep working.",
    });
  });

  test.each([
    [undefined],
    [{ state: "signed-out", message: "Sign in" }],
    [{ state: "expired" }],
    [{ state: "needs-auth", message: "  " }],
  ])("rejects a malformed turn-time auth notice %#", (value) => {
    expect(normalizeProviderAuthNotice(value)).toBeUndefined();
  });

  test("reads a turn-time auth notice field by field and bounds it", () => {
    expect(
      normalizeProviderAuthNotice({
        state: "expired",
        message: ` ${"m".repeat(600)} `,
        occurrenceId: "o".repeat(200),
        accessToken: "never copied",
      }),
    ).toEqual({
      kind: "auth",
      state: "expired",
      message: "m".repeat(500),
      occurrenceId: "o".repeat(128),
    });
  });

  test("shows a Codex login renewal as the first auth notice on both snapshot reads", async () => {
    const authNotice = {
      state: "expired" as const,
      message: "Refreshing the OpenAI login",
      occurrenceId: "renewal-1",
    };
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      if (url.endsWith("/config")) return Response.json({ model: "gpt-5.5" });
      return Response.json({ status: "running", messageRevision: 0, authNotice });
    }, codexConnection);
    const expected = { kind: "auth" as const, ...authNotice };
    expect((await provider.interactiveSnapshot!("session-1")).notices).toEqual([expected]);
    expect((await provider.sessionStateSnapshot!("session-1")).notices).toEqual([expected]);
  });

  test("shows a Claude login refused mid-turn as an auth notice", async () => {
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      return Response.json({
        status: "error",
        authNotice: {
          state: "expired",
          message: "Claude's login was refused. Sign in to Claude again to keep working.",
          occurrenceId: "assistant-1",
        },
      });
    }, claudeConnection);
    const expected = {
      kind: "auth" as const,
      state: "expired" as const,
      message: "Claude's login was refused. Sign in to Claude again to keep working.",
      occurrenceId: "assistant-1",
    };
    expect((await provider.interactiveSnapshot!("session-1")).notices).toContainEqual(expected);
    expect((await provider.sessionStateSnapshot!("session-1")).notices).toEqual([expected]);
  });

  test("carries Codex readiness through the interactive snapshot only when reported", async () => {
    let signedOut = true;
    const { provider } = httpProvider((url) => {
      if (url.endsWith("/messages")) return Response.json({ messages: [] });
      if (url.endsWith("/config")) return Response.json({ model: "gpt-5.5" });
      return Response.json({
        status: "idle",
        messageRevision: 0,
        ...(signedOut
          ? {
              readiness: {
                state: "authentication-required",
                message: "You've been signed out of Codex. Sign in again to keep working.",
              },
            }
          : {}),
      });
    }, codexConnection);

    expect((await provider.interactiveSnapshot!("session-1")).readiness).toEqual({
      state: "authentication-required",
      message: "You've been signed out of Codex. Sign in again to keep working.",
    });
    signedOut = false;
    expect((await provider.interactiveSnapshot!("session-1")).readiness).toBeUndefined();
  });
});

test("background human-prompt observations use only the no-touch route", async () => {
  const body = {
    messages: [
      { parts: [{ toolState: "pending", toolOutput: "https://github.com/login/device" }] },
    ],
    backgroundTasks: [],
  };
  const { provider, requests } = httpProvider(() => Response.json(body));
  expect(await provider.humanPromptOutput!("session-1")).toEqual(body);
  expect(requests.map((request) => request.url)).toEqual([
    "http://claude.test/session/session-1/human-prompts",
  ]);
  // A missing route is an ordinary failure, never an empty observation.
  const missing = httpProvider(() => new Response("", { status: 404 }));
  await expect(missing.provider.humanPromptOutput!("session-1")).rejects.toThrow("HTTP 404");
  expect(missing.requests).toHaveLength(1);
  const noMethod = httpProvider(() => new Response("", { status: 405 }));
  await expect(noMethod.provider.humanPromptOutput!("session-1")).rejects.toThrow("HTTP 405");
});

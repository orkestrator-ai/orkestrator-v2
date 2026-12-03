/**
 * Stable ACP (SDK 2.9+) over the real bridge and the fake agent: the client
 * capabilities offered at `initialize`, sub-agent cards and their messages,
 * plans by id, compaction rows, standard elicitation, child-session requests,
 * standard `session/fork` and ACP's `-32002`.
 */
import { describe, expect, test } from "bun:test";
import { todoListSnapshotFromToolCall } from "@orkestrator/protocol/task-list";
import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import { normalizeBridgePart } from "./acp-persistence.js";
import {
  nativeFetch,
  sharedBridge,
  spawnBridge,
  temporaryDirectory,
  waitFor,
  type SharedBridge,
} from "./acp-test-harness.js";

type Part = Record<string, unknown> & { type: string };
type Session = {
  status: string;
  error?: string;
  messages: Array<{ id: string; role: string; parts: Part[] }>;
};

const askPolicy = {
  id: "interactive-host",
  sandbox: "none",
  approvals: "ask",
  projectResources: true,
  networkAccess: "full",
} as const;

function client(bridge: SharedBridge) {
  const { base, headers } = bridge;
  const open = async (): Promise<string> => {
    const { id } = (await nativeFetch(`${base}/session/create`, {
      method: "POST",
      headers,
      body: JSON.stringify({ policy: askPolicy }),
    }).then((response) => response.json())) as { id: string };
    bridge.track(id);
    return id;
  };
  const session = (id: string) =>
    nativeFetch(`${base}/session/${id}`, { headers }).then((response) =>
      response.json(),
    ) as Promise<Session>;
  const prompt = async (id: string, text: string) => {
    const sent = await nativeFetch(`${base}/session/${id}/prompt`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: text, requestId: `${text.slice(0, 40)}-${Math.random()}` }),
    });
    expect(sent.status).toBe(202);
  };
  const settled = (id: string) =>
    waitFor(
      () => session(id),
      (value) => value.status !== "running",
    );
  const run = async (id: string, text: string) => {
    await prompt(id, text);
    return settled(id);
  };
  const parts = (value: Session) => value.messages.flatMap((message) => message.parts);
  const text = (value: Session) => JSON.stringify(value.messages);
  const interactions = (id: string) =>
    nativeFetch(`${base}/session/${id}/interactions`, { headers })
      .then((response) => response.json())
      .then((body) => (body as { interactions: Array<Record<string, unknown>> }).interactions);
  const answer = (id: string, interaction: string, body: unknown) =>
    nativeFetch(`${base}/session/${id}/interactions/${encodeURIComponent(interaction)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
  return { open, session, prompt, settled, run, parts, text, interactions, answer };
}

const updates = (...frames: unknown[]) => `STABLE_UPDATES:${JSON.stringify(frames)}`;

describe("stable ACP updates (generic agent)", () => {
  const shared = sharedBridge();
  const bridge = () => client(shared);

  test("initialize offers plan, subagents, compaction and elicitation", async () => {
    const file = resolve(await temporaryDirectory(), "initialize.jsonl");
    await shared.agentEnv({ FAKE_ACP_INITIALIZE_REQUEST_FILE: file });
    const id = await bridge().open();
    await bridge().run(id, "DIRECT:hello");
    const [request] = (await fs.readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(request.params.clientCapabilities).toMatchObject({
      plan: {},
      subagents: {},
      elicitation: { form: {}, url: {} },
      session: { compaction: {}, notices: {}, configOptions: { boolean: {} } },
    });
  });

  test("a sub-agent card carries its child's calls and messages", async () => {
    const id = await bridge().open();
    const value = await bridge().run(
      id,
      updates(
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          title: "Reviewer",
          description: "Reviews the diff",
          state: { state: "running" },
          capabilities: { cancel: {} },
        },
        {
          sessionId: "child-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_1",
            title: "Read notes.md",
            kind: "read",
            status: "completed",
          },
        },
        // A chunk before the upsert naming its participants waits for it.
        {
          sessionUpdate: "session_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "Looks " },
        },
        {
          sessionUpdate: "session_message",
          messageId: "m1",
          senderSessionId: "child-1",
          recipientSessionId: "fake-session",
        },
        {
          sessionUpdate: "session_message_chunk",
          messageId: "m1",
          content: { type: "text", text: "good" },
        },
        // Traffic for a session nobody announced is not ours.
        {
          sessionId: "stranger",
          update: { sessionUpdate: "tool_call", toolCallId: "call_x", title: "Stranger" },
        },
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-1",
          state: { state: "idle", stopReason: "end_turn" },
        },
      ),
    );
    const parts = bridge().parts(value);
    const card = parts.find((part) => part.toolUseId === "acp-subagent:child-1");
    expect(card).toMatchObject({
      type: "tool-invocation",
      toolName: "Agent",
      toolTitle: "Reviewer",
      agentState: "finished",
      toolArgs: { description: "Reviews the diff", subagentSessionId: "child-1" },
    });
    expect(parts.find((part) => part.toolUseId === "child-1/call_1")).toMatchObject({
      toolTitle: "Read notes.md",
      parentTaskUseId: "acp-subagent:child-1",
    });
    expect(parts.find((part) => part.sourcePartId === "session-message:m1")).toMatchObject({
      type: "text",
      content: "Looks good",
      parentTaskUseId: "acp-subagent:child-1",
    });
    expect(parts.some((part) => String(part.toolUseId ?? "").includes("call_x"))).toBe(false);
  });

  test("a child that stops on an error fails its card", async () => {
    const id = await bridge().open();
    const value = await bridge().run(
      id,
      updates(
        { sessionUpdate: "subagent_update", sessionId: "child-2", state: { state: "running" } },
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-2",
          state: { state: "idle", stopReason: "error", error: { code: -32603, message: "boom" } },
        },
      ),
    );
    const card = bridge()
      .parts(value)
      .find((part) => part.toolUseId === "acp-subagent:child-2");
    expect(card).toMatchObject({ agentState: "failed" });
    expect(String(card?.toolError)).toContain("boom");
  });

  test("plans are addressed by id: entries, Markdown and removal", async () => {
    const id = await bridge().open();
    const entries = [
      { content: "Write tests", status: "in_progress", priority: "high" },
      { content: "Ship", status: "pending", priority: "low" },
    ];
    let value = await bridge().run(
      id,
      updates(
        { sessionUpdate: "plan_update", plan: { type: "items", planId: "p1", entries } },
        {
          sessionUpdate: "plan_update",
          plan: {
            type: "markdown",
            planId: "p2",
            content: "# Plan\n\n- one",
            path: "/tmp/plan.md",
          },
        },
      ),
    );
    let parts = bridge().parts(value);
    const checklist = parts.find((part) => (part.toolArgs as { planId?: string })?.planId === "p1");
    expect(checklist?.toolArgs).toMatchObject({ planId: "p1", todos: [{}, {}] });
    // The shared normaliser reads the card as the backend projection will.
    expect(
      todoListSnapshotFromToolCall(checklist?.toolName as string, checklist?.toolArgs),
    ).toEqual({
      planId: "p1",
      items: [
        expect.objectContaining({ content: "Write tests", status: "in_progress" }),
        expect.objectContaining({ content: "Ship", status: "pending" }),
      ],
    });
    expect(parts.find((part) => part.toolUseId === "acp-plan:p2")).toMatchObject({
      toolName: "create_plan",
      toolOutput: "# Plan\n\n- one",
      toolArgs: { planId: "p2", path: "/tmp/plan.md" },
    });

    value = await bridge().run(
      id,
      updates(
        { sessionUpdate: "plan_removed", planId: "p1" },
        { sessionUpdate: "plan_removed", planId: "p2" },
        { sessionUpdate: "plan_removed", planId: "never-seen" },
      ),
    );
    parts = bridge().parts(value);
    const cleared = parts.find((part) => (part.toolArgs as { planId?: string })?.planId === "p1");
    expect(cleared).toMatchObject({ toolArgs: { todos: [], cleared: true, planId: "p1" } });
    expect(todoListSnapshotFromToolCall(cleared?.toolName as string, cleared?.toolArgs)).toEqual({
      items: [],
      planId: "p1",
      cleared: true,
    });
    const removed = parts.find((part) => part.toolUseId === "acp-plan:p2");
    expect(removed).toMatchObject({ toolArgs: { cleared: true } });
    expect(removed?.toolOutput).toBeUndefined();
  });

  test("compactions are rows with a status, a summary and an error", async () => {
    const id = await bridge().open();
    const value = await bridge().run(
      id,
      updates(
        {
          sessionUpdate: "compaction_summary_chunk",
          compactionId: "c1",
          content: { type: "text", text: "Draft" },
        },
        {
          sessionUpdate: "compaction_update",
          compactionId: "c1",
          status: "completed",
          summary: [{ type: "text", text: "Summary of the work" }],
        },
        {
          sessionUpdate: "compaction_update",
          compactionId: "c2",
          status: "failed",
          error: "Too large",
        },
        { sessionUpdate: "compaction_update", compactionId: "c3", status: "cancelled" },
      ),
    );
    const rows = bridge()
      .parts(value)
      .filter((part) => part.type === "compaction");
    expect(rows).toEqual([
      expect.objectContaining({
        compactionId: "c1",
        content: "Summary of the work",
        toolState: "success",
      }),
      expect.objectContaining({ compactionId: "c2", toolState: "failure", toolError: "Too large" }),
      expect.objectContaining({
        compactionId: "c3",
        toolState: "failure",
        toolError: "Compaction cancelled",
      }),
    ]);
  });

  const NAME_FORM = {
    mode: "form",
    message: "What is your name?",
    requestedSchema: {
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    },
  };

  test("a form elicitation is a form card and the answer reaches the agent", async () => {
    const id = await bridge().open();
    await bridge().prompt(id, `ELICIT:${JSON.stringify(NAME_FORM)}`);
    const [card] = await waitFor(
      () => bridge().interactions(id),
      (value) => value.length > 0,
    );
    expect(card).toMatchObject({ kind: "mcp-form", message: "What is your name?" });
    // An answer that breaks the form is refused and the card stays.
    expect(
      (await bridge().answer(id, String(card!.id), { action: "accept", content: {} })).status,
    ).toBe(400);
    const answered = await bridge().answer(id, String(card!.id), {
      action: "accept",
      content: { name: "Ada" },
    });
    expect(answered.status).toBe(200);
    const value = await bridge().settled(id);
    expect(bridge().text(value)).toContain(
      'elicited:{\\"action\\":\\"accept\\",\\"content\\":{\\"name\\":\\"Ada\\"}}',
    );
  });

  test.each([
    ["decline", "decline"],
    ["cancel", "cancel"],
  ])("a %s answer is sent as action %s", async (action, expected) => {
    const id = await bridge().open();
    await bridge().prompt(id, `ELICIT:${JSON.stringify(NAME_FORM)}`);
    const [card] = await waitFor(
      () => bridge().interactions(id),
      (value) => value.length > 0,
    );
    await bridge().answer(id, String(card!.id), { action });
    const value = await bridge().settled(id);
    expect(bridge().text(value)).toContain(`elicited:{\\"action\\":\\"${expected}\\"}`);
  });

  test("a url elicitation accepts only on the person's answer", async () => {
    const id = await bridge().open();
    await bridge().prompt(
      id,
      `ELICIT:${JSON.stringify({ mode: "url", elicitationId: "e-1", url: "https://example.com/auth", message: "Sign in" })}`,
    );
    const [card] = await waitFor(
      () => bridge().interactions(id),
      (value) => value.length > 0,
    );
    expect(card).toMatchObject({ kind: "mcp-url", url: "https://example.com/auth" });
    await bridge().answer(id, String(card!.id), { action: "accept" });
    const value = await bridge().settled(id);
    expect(bridge().text(value)).toContain('elicited:{\\"action\\":\\"accept\\"}');
  });

  test("a link that is not http(s), or an unknown mode, is declined at once", async () => {
    const id = await bridge().open();
    let value = await bridge().run(
      id,
      `ELICIT:${JSON.stringify({ mode: "url", elicitationId: "e-2", url: "javascript:alert(1)", message: "x" })}`,
    );
    expect(bridge().text(value)).toContain('elicited:{\\"action\\":\\"decline\\"}');
    value = await bridge().run(id, `ELICIT:${JSON.stringify({ mode: "_custom", message: "x" })}`);
    expect(bridge().text(value)).toContain('elicited:{\\"action\\":\\"decline\\"}');
  });

  test("Stop answers a parked elicitation with cancel, never accept", async () => {
    const id = await bridge().open();
    await bridge().prompt(id, `ELICIT:${JSON.stringify(NAME_FORM)}`);
    await waitFor(
      () => bridge().interactions(id),
      (value) => value.length > 0,
    );
    const { base, headers } = shared;
    await nativeFetch(`${base}/session/${id}/cancel`, { method: "POST", headers });
    const value = await bridge().settled(id);
    expect(bridge().text(value)).toContain('elicited:{\\"action\\":\\"cancel\\"}');
    expect(await bridge().interactions(id)).toEqual([]);
  });

  test("a child's permission request is parked on its parent and answered", async () => {
    const id = await bridge().open();
    await bridge().prompt(id, "CHILD_PERMISSION:child-9");
    const { base, headers } = shared;
    const listed = await waitFor(
      () =>
        nativeFetch(`${base}/session/${id}/approvals`, { headers })
          .then((response) => response.json())
          .then((body) => (body as { approvals: Array<Record<string, unknown>> }).approvals),
      (value) => value.length > 0,
    );
    expect(listed[0]).toMatchObject({ kind: "file-change", paths: ["/work/notes.md"] });
    await nativeFetch(`${base}/session/${id}/approvals/${String(listed[0]!.id)}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ optionId: "allow" }),
    });
    const value = await bridge().settled(id);
    expect(bridge().text(value)).toContain("child-permission:");
    expect(bridge().text(value)).toContain('\\"optionId\\":\\"allow\\"');
    expect(
      bridge()
        .parts(value)
        .find((part) => part.toolUseId === "child-9/call_1"),
    ).toMatchObject({
      parentTaskUseId: "acp-subagent:child-9",
    });
  });

  test("a sub-agent is a background task, stoppable only with its cancel grant", async () => {
    const id = await bridge().open();
    await bridge().run(
      id,
      updates(
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-c/%",
          title: "Cancellable",
          state: { state: "running" },
          capabilities: { cancel: {} },
        },
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-k",
          title: "Kept",
          state: { state: "running" },
        },
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-d",
          title: "Done",
          state: { state: "running" },
        },
        {
          sessionUpdate: "subagent_update",
          sessionId: "child-d",
          state: { state: "idle", stopReason: "end_turn" },
        },
      ),
    );
    const { base, headers } = shared;
    const status = (await nativeFetch(`${base}/session/${id}/status`, { headers }).then(
      (response) => response.json(),
    )) as { backgroundTasks: Record<string, Record<string, unknown>> };
    const tasks = status.backgroundTasks;
    expect(tasks["acp-subagent:child-c/%"]).toMatchObject({
      status: "running",
      taskType: "local_agent",
      description: "Cancellable",
      cancellable: true,
    });
    expect(tasks["acp-subagent:child-k"]).toMatchObject({ status: "running", cancellable: false });
    expect(tasks["acp-subagent:child-d"]).toMatchObject({
      status: "completed",
      cancellable: false,
    });
    expect(typeof tasks["acp-subagent:child-d"]!.durationMs).toBe("number");
    expect(typeof tasks["acp-subagent:child-d"]!.endedAt).toBe("number");
    const stop = (task: string) =>
      nativeFetch(`${base}/session/${id}/tasks/${encodeURIComponent(task)}/stop`, {
        method: "POST",
        headers,
      });
    expect(
      (
        await nativeFetch(`${base}/session/${id}/tasks/%ZZ/stop`, {
          method: "POST",
          headers,
        })
      ).status,
    ).toBe(400);
    expect((await stop("acp-subagent:child-k")).status).toBe(409);
    expect((await stop("acp-subagent:child-d")).status).toBe(409);
    expect((await stop("acp-subagent:child-c/%")).status).toBe(202);
  });

  test("Stop writes one interruption row, and it survives a restore", async () => {
    const id = await bridge().open();
    const { base, headers } = shared;
    await bridge().prompt(id, "needs permission");
    await waitFor(
      () =>
        nativeFetch(`${base}/session/${id}/approvals`, { headers }).then((response) =>
          response.json(),
        ) as Promise<{ approvals: unknown[] }>,
      (value) => value.approvals.length === 1,
    );
    await nativeFetch(`${base}/session/${id}/cancel`, { method: "POST", headers });
    await nativeFetch(`${base}/session/${id}/cancel`, { method: "POST", headers });
    const value = await bridge().settled(id);
    const rows = bridge()
      .parts(value)
      .filter((part) => part.type === "status" && part.interruption !== undefined);
    expect(rows).toEqual([
      expect.objectContaining({ content: "Interrupted by user", interruption: { source: "user" } }),
    ]);
    expect(normalizeBridgePart(rows[0], 0, "m")).toMatchObject({
      type: "status",
      content: "Interrupted by user",
      interruption: { source: "user" },
    });
  });

  test("/status reports whether the session can fork", async () => {
    const id = await bridge().open();
    await bridge().run(id, "DIRECT:one");
    const status = (await nativeFetch(`${shared.base}/session/${id}/status`, {
      headers: shared.headers,
    }).then((response) => response.json())) as { capabilities?: { fork?: boolean } };
    expect(status.capabilities).toEqual({ fork: false });
  });

  test("-32002 on a prompt is an unknown session, with fixed text", async () => {
    const id = await bridge().open();
    const value = await bridge().run(id, "NOT_FOUND");
    expect(value.error).toContain("ACP session was not found");
    expect(bridge().text(value)).not.toContain("/private/path");
  });

  test("-32002 on a resume's load is a 404", async () => {
    const { base, headers } = shared;
    await shared.agentEnv({ FAKE_ACP_LOAD_NOT_FOUND: "1" });
    const listed = (await nativeFetch(`${base}/session/list`, { headers }).then((response) =>
      response.json(),
    )) as { sessions: Array<{ id: string; title?: string }> };
    const external = listed.sessions.find((entry) => entry.title === "Previous ACP work");
    const resumed = await nativeFetch(`${base}/session/resume`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: external!.id }),
    });
    expect(resumed.status).toBe(404);
    expect(await resumed.json()).toEqual({ error: "ACP session was not found" });
  });
});

describe("stable ACP features withheld from Grok", () => {
  const shared = sharedBridge({
    ACP_PROVIDER: "grok",
    XAI_API_KEY: "test-key",
    FAKE_ACP_AUTH_METHOD: "cached_token",
  });

  test("Grok is offered none of them, and elicitation/create is refused", async () => {
    const file = resolve(await temporaryDirectory(), "initialize.jsonl");
    await shared.agentEnv({ FAKE_ACP_INITIALIZE_REQUEST_FILE: file });
    const grok = client(shared);
    const id = await grok.open();
    const value = await grok.run(
      id,
      `ELICIT:${JSON.stringify({ mode: "form", message: "x", requestedSchema: { type: "object" } })}`,
    );
    expect(grok.text(value)).toContain("-32601");
    const [request] = (await fs.readFile(file, "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const offered = request.params.clientCapabilities;
    expect(offered).not.toHaveProperty("plan");
    expect(offered).not.toHaveProperty("subagents");
    expect(offered).not.toHaveProperty("elicitation");
    expect(offered.session).not.toHaveProperty("compaction");
  });
});

describe("standard session/fork (Antigravity)", () => {
  async function antigravity(agentEnv: Record<string, string>) {
    const workspace = await temporaryDirectory();
    const requests = resolve(workspace, "fork-requests.jsonl");
    const bridge = await spawnBridge({
      env: {
        CWD: workspace,
        ACP_PROVIDER: "antigravity",
        FAKE_ACP_FORK_REQUEST_FILE: requests,
        ...agentEnv,
      },
    });
    const { id } = (await nativeFetch(`${bridge.base}/session/create`, {
      method: "POST",
      headers: bridge.headers,
      body: JSON.stringify({}),
    }).then((response) => response.json())) as { id: string };
    const url = `${bridge.base}/session/${id}`;
    const send = async (prompt: string) => {
      await nativeFetch(`${url}/prompt`, {
        method: "POST",
        headers: bridge.headers,
        body: JSON.stringify({ prompt, requestId: prompt }),
      });
      return waitFor(
        () =>
          nativeFetch(url, { headers: bridge.headers }).then((response) =>
            response.json(),
          ) as Promise<Session>,
        (session) => session.status === "idle",
      );
    };
    const fork = (body: unknown = {}) =>
      nativeFetch(`${url}/fork`, {
        method: "POST",
        headers: bridge.headers,
        body: JSON.stringify(body),
      });
    const forkRequests = async () =>
      (await fs.readFile(requests, "utf8").catch(() => ""))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    return { bridge, id, send, fork, forkRequests, workspace };
  }

  test("an agent advertising sessionCapabilities.fork forks through session/fork", async () => {
    const run = await antigravity({ FAKE_ACP_FORK_CAPABILITY: "1" });
    {
      const session = await run.send("DIRECT:one");
      const lastAnswer = session.messages.at(-1)!;
      const response = await run.fork({ upToMessageId: lastAnswer.id });
      expect(response.status).toBe(200);
      const { sessionId } = (await response.json()) as { sessionId: string };
      expect(sessionId).not.toBe(run.id);
      const [request] = await run.forkRequests();
      expect(request).toMatchObject({
        method: "session/fork",
        sessionId: "fake-session",
        additionalDirectories: [],
      });
      expect(typeof request?.cwd).toBe("string");
    }
  });

  test("a fork at an earlier turn is refused, and none without the capability", async () => {
    const run = await antigravity({ FAKE_ACP_FORK_CAPABILITY: "1" });
    {
      const first = await run.send("DIRECT:one");
      const firstAnswer = first.messages.find((message) => message.role === "assistant")!;
      await run.send("DIRECT:two");
      const refused = await run.fork({ upToMessageId: firstAnswer.id });
      expect(refused.status).toBe(422);
      expect(await run.forkRequests()).toEqual([]);
    }
    const without = await antigravity({});
    {
      await without.send("DIRECT:one");
      const response = await without.fork();
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({
        error: "antigravity does not support session forks",
      });
    }
  });
});

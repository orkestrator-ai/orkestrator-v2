import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { withService } from "../native-agent/service-projection-test-support.js";
import { readProviderStatus } from "../agent-provider-contract.js";
import { AmbiguousPromptDispatchError, PromptRejectedError } from "../agent-provider-contract.js";
import { waitUntil } from "../agent-provider-test-support.js";
import { FakeOpenCode2Server, fakeOpenCode2Model } from "./fake-server.test-support.js";
import type { NativeAgentExecutionPolicy } from "@orkestrator/protocol/native-agent";
import { openCode2ConfiguredUserMcpServers } from "./mcp.js";
import { OpenCode2Provider, parseOpenCode2Model } from "./provider.js";

let server: FakeOpenCode2Server | undefined;
let provider: OpenCode2Provider | undefined;
afterEach(async () => {
  await provider?.dispose();
  server?.stop();
  provider = undefined;
  server = undefined;
});

function setup(options: { monitorEvents?: boolean; now?: () => number } = {}) {
  server = new FakeOpenCode2Server();
  const client = server.client();
  provider = new OpenCode2Provider(client, {
    monitorEvents: options.monitorEvents ?? false,
    stopSettleMs: 250,
    monitorRetryMs: 5,
    now: options.now,
  });
  return { server, client, provider };
}

describe("parseOpenCode2Model", () => {
  test("splits provider/model on the first slash only", () => {
    expect(parseOpenCode2Model("openrouter/anthropic/claude")).toEqual({
      providerID: "openrouter",
      id: "anthropic/claude",
    });
    expect(parseOpenCode2Model("bare")).toBeUndefined();
    expect(parseOpenCode2Model("/x")).toBeUndefined();
    expect(parseOpenCode2Model("x/")).toBeUndefined();
  });
});

describe("OpenCode2Provider", () => {
  test("creates a session with its model and dispatches a prompt carrying the request id", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "Implement", { model: "fixture/fixture" });
    expect(server.sessions.get(id)?.model).toEqual({ providerID: "fixture", id: "fixture" });
    await provider.send(id, "hello", { requestId: "req-1", model: "fixture/fixture" });
    // The model was already applied at creation: no switch call.
    expect(
      server.calls.filter((call) => call.method === "POST" && call.path.endsWith("/model")),
    ).toHaveLength(0);
    const prompt = server.calls.find((call) => call.path.endsWith("/prompt"))!;
    expect(prompt.body).toMatchObject({
      text: "hello",
      delivery: "queue",
      metadata: { orkestrator: { requestId: "req-1" } },
    });
    expect(String((prompt.body as { id: string }).id)).toMatch(/^msg_[0-9a-f]{12}/);
    expect(await provider.dispatchStatus(id, "req-1")).toBe("dispatched");
    expect(await provider.dispatchStatus(id, "never-sent")).toBe("unknown");
  });

  test("a model change is applied before the prompt", async () => {
    const { server, provider } = setup();
    server.models.push(fakeOpenCode2Model("openai", "gpt-5"));
    const id = await provider.createSession("build", "x");
    await provider.send(id, "hi", { requestId: "r", model: "openai/gpt-5" });
    // The session's switch and prompt only (`GET /api/model` is the catalogue read).
    const paths = server.calls
      .filter((call) => call.method === "POST" && call.path.startsWith("/api/session/"))
      .map((call) => call.path.split("/").at(-1))
      .filter((path) => path === "model" || path === "prompt");
    expect(paths).toEqual(["model", "prompt"]);
    expect(server.sessions.get(id)?.model).toEqual({ providerID: "openai", id: "gpt-5" });
  });

  test("a 4xx refusal is definitive: rejected, and later reported absent", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    server.failNextPrompt = { status: 400, body: { _tag: "InvalidRequestError", message: "no" } };
    await expect(provider.send(id, "hi", { requestId: "r1" })).rejects.toBeInstanceOf(
      PromptRejectedError,
    );
    expect(await provider.dispatchStatus(id, "r1")).toBe("absent");
  });

  test("a 5xx proves nothing: the dispatch is ambiguous and stays unknown", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    server.failNextPrompt = "network";
    await expect(provider.send(id, "hi", { requestId: "r2" })).rejects.toBeInstanceOf(
      AmbiguousPromptDispatchError,
    );
    expect(await provider.dispatchStatus(id, "r2")).toBe("unknown");
  });

  test("a command the server does not list is refused before anything is sent", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    server.commands = [];
    await expect(
      provider.send(id, "hi", {
        requestId: "r",
        command: { name: "review" } as never,
      }),
    ).rejects.toThrow("is not an OpenCode command");
    expect(
      server.calls.some((call) => call.path.endsWith("/prompt") || call.path.endsWith("/command")),
    ).toBe(false);
  });

  test("activity reads one active-session map; a parked question reads as waiting", async () => {
    const { server, provider } = setup();
    const a = await provider.createSession("build", "a");
    const b = await provider.createSession("build", "b");
    await provider.send(a, "go", { requestId: "ra" });
    expect(await provider.activityBatch([a, b])).toEqual(
      new Map([
        [a, "working"],
        [b, "idle"],
      ]),
    );
    server.sessions.get(a)!.forms.push({ id: "frm_1", sessionID: a, title: "Q", fields: {} });
    expect(await provider.status(a)).toBe("blocked");
    server.finishRun(a);
    expect(await provider.status(a)).toBe("idle");
    expect(await provider.status(b)).toBe("idle");
    // Histories were never read for activity.
    expect(server.calls.some((call) => call.path.endsWith("/message"))).toBe(false);
  });

  test("a steer aimed at the running run is delivered into it", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    await provider.send(id, "work", { requestId: "r" });
    const run = await provider.activeSteerRun(id);
    expect(run.state).toBe("running");
    const runId = (run as { runId: string }).runId;
    const outcome = await provider.performSessionAction(id, {
      kind: "steer",
      text: "also do this",
      requestId: "steer-1",
      expectedRunId: runId,
    });
    expect(outcome).toEqual({ outcome: "applied", requestId: "steer-1" });
    expect(server.calls.at(-1)?.body).toMatchObject({
      delivery: "steer",
      metadata: { orkestrator: { requestId: "steer-1", steer: true } },
    });
    expect(await provider.steerStatus(id, "steer-1")).toBe("dispatched");
  });

  test("a steer aimed at a run that has settled is not sent", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    await provider.send(id, "work", { requestId: "r" });
    const runId = ((await provider.activeSteerRun(id)) as { runId: string }).runId;
    server.finishRun(id);
    const before = server.calls.length;
    expect(
      await provider.performSessionAction(id, {
        kind: "steer",
        text: "too late",
        requestId: "s-idle",
        expectedRunId: runId,
      }),
    ).toEqual({ outcome: "idle" });
    // A new run has started since: the old run id no longer matches.
    await provider.send(id, "next", { requestId: "r2" });
    expect(
      await provider.performSessionAction(id, {
        kind: "steer",
        text: "too late",
        requestId: "s-mismatch",
        expectedRunId: runId,
      }),
    ).toEqual({ outcome: "mismatch" });
    const steers = server.calls
      .slice(before)
      .filter((call) => (call.body as { delivery?: string } | undefined)?.delivery === "steer");
    expect(steers).toHaveLength(0);
  });

  test("abort interrupts and denies parked permissions and questions", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    await provider.send(id, "work", { requestId: "r" });
    const session = server.sessions.get(id)!;
    session.permissions.push({ id: "per_1", sessionID: id, action: "shell", resources: ["ls"] });
    session.forms.push({ id: "frm_1", sessionID: id, title: "Q", fields: {} });
    // Abort with the run still open: the fake interrupts it on request.
    await provider.abort(id);
    expect(session.running).toBe(false);
    // The rejections are sent concurrently, so they reach the server in either
    // order; the contract is that each parked request is rejected exactly once.
    expect(session.replies).toHaveLength(2);
    expect(session.replies).toEqual(
      expect.arrayContaining([
        { kind: "permission", id: "per_1", decision: "reject" },
        { kind: "form", id: "frm_1", decision: "rejected" },
      ]),
    );
  });

  test("close stops the session without deleting it", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "x");
    await provider.closeSession(id);
    expect(
      server.calls.some((call) => call.method === "DELETE" && call.path === `/api/session/${id}`),
    ).toBe(false);
    expect(server.sessions.has(id)).toBe(true);
  });

  test("live events invalidate cached activity; dispose stops the monitor", async () => {
    const { server, provider } = setup({ monitorEvents: true });
    const id = await provider.createSession("build", "x");
    await provider.send(id, "work", { requestId: "r" });
    expect(await provider.activity(id)).toBe("working");
    server.finishRun(id);
    // The settle event marks the session dirty, so the next read goes to the server.
    for (let attempt = 0; attempt < 50 && (await provider.activity(id)) !== "idle"; attempt++) {
      await Bun.sleep(10);
    }
    expect(await provider.activity(id)).toBe("idle");
    await provider.dispose();
    expect(provider.observationStreamLive()).toBe(false);
  });

  test("review observations carry the cumulative session meter while running and after settlement", async () => {
    const { server, provider } = setup();
    const id = await provider.createSession("review", "Reviewer 3");
    await provider.send(id, "review", { requestId: "r" });
    const session = server.sessions.get(id)!;
    expect(await readProviderStatus(provider, id)).toEqual({ status: "running" });

    session.info.tokens = { input: 12_000, output: 345, cache: { read: 600, write: 50 } };
    expect(await readProviderStatus(provider, id)).toMatchObject({
      status: "running",
      contextUsage: { sessionTokens: 12_995, cacheReadTokens: 600, source: "opencode" },
    });

    server.finishRun(id);
    session.info.tokens = { input: 15_000, output: 400, cache: { read: 900, write: 50 } };
    const before = server.calls.length;
    expect(await readProviderStatus(provider, id)).toMatchObject({
      status: "idle",
      contextUsage: { sessionTokens: 16_350, cacheReadTokens: 900 },
    });
    const calls = server.calls.slice(before);
    expect(calls.filter((call) => call.path === `/api/session/${id}`)).toHaveLength(1);
    expect(calls.some((call) => call.path.endsWith("/message"))).toBe(false);
  });

  test("an unavailable usage read preserves the running status and retries on the next observation", async () => {
    const { server, client, provider } = setup();
    const id = await provider.createSession("review", "Reviewer 1");
    await provider.send(id, "review", { requestId: "r" });
    server.sessions.get(id)!.info.tokens = { input: 50, output: 10 };
    spyOn(client, "getSession").mockRejectedValueOnce(new Error("unavailable"));
    expect(await readProviderStatus(provider, id)).toEqual({ status: "running" });
    expect(await readProviderStatus(provider, id)).toMatchObject({
      status: "running",
      contextUsage: { sessionTokens: 60 },
    });
  });

  test("a fresh observation bypasses cached activity while the event stream is open", async () => {
    const { server, provider } = setup({ monitorEvents: true, now: () => 0 });
    await waitUntil(() => server.eventConnections === 1);
    const id = await provider.createSession("build", "x");
    const session = server.sessions.get(id)!;
    session.running = true;

    expect(await provider.observeSession(id)).toMatchObject({ status: "running" });

    // The server is idle before it has emitted any event about the change.
    session.running = false;
    const beforeCached = server.calls.length;
    expect(await provider.observeSession(id)).toMatchObject({ status: "running" });
    expect(
      server.calls.slice(beforeCached).some((call) => call.path === "/api/session/active"),
    ).toBe(false);

    const beforeFresh = server.calls.length;
    expect(await provider.observeSession(id, { fresh: true })).toMatchObject({ status: "idle" });
    expect(server.calls[beforeFresh]).toMatchObject({ method: "GET", path: "/api/session/active" });
  });
});

describe("a policy's user MCP selection on 2.x", () => {
  const selecting = (userMcpServers: string[]): NativeAgentExecutionPolicy => ({
    id: "pipeline",
    sandbox: "none",
    approvals: "auto-approve",
    projectResources: true,
    networkAccess: "full",
    capabilityPolicy: { deny: [], userMcpServers },
  });
  const effect = (rules: unknown[] | undefined, action: string) =>
    (rules as Array<{ action: string; effect: string }> | undefined)?.findLast(
      (rule) => rule.action === action,
    )?.effect;

  test("denies every listed user server the selection leaves out, never Orkestrator's", async () => {
    const { server, provider } = setup();
    for (const name of ["docs", "linear", "orkestrator_tab_abc", "orkestrator_workflow_result"]) {
      server.mcp.set(name, { config: {}, status: "connected" });
    }
    const id = await provider.createSession("build", "x", { policy: selecting(["docs"]) });
    const rules = server.sessions.get(id)?.rules;
    expect(effect(rules, "linear_*")).toBe("deny");
    expect(effect(rules, "docs_*")).toBe("allow");
    expect(effect(rules, "orkestrator_tab_abc_*")).toBeUndefined();

    // A policy that narrows nothing reads no list.
    const before = server.calls.filter((call) => call.path === "/api/mcp").length;
    await provider.createSession("build", "y", {
      policy: { ...selecting([]), capabilityPolicy: { deny: [] } },
    });
    expect(server.calls.filter((call) => call.path === "/api/mcp").length).toBe(before);
  });

  test("refuses the session when the server list cannot be read", async () => {
    await expect(
      openCode2ConfiguredUserMcpServers(
        {
          listMcpServers: async () => {
            throw new Error("down");
          },
        },
        selecting([]),
      ),
    ).rejects.toThrow("could not be applied");
  });
});

test("a deleted session is missing and ensureSession replaces its mapping before the next prompt", async () => {
  const { server, provider } = setup();
  await withService(
    { prefix: "ork-oc2-deleted-", provider: async () => provider },
    async ({ service }) => {
      const identity = {
        environmentId: "env-1",
        agent: "opencode" as const,
        logicalSessionKey: "env-env-1:deleted",
      };
      const first = await service.ensureSession(identity);
      server.sessions.delete(first.providerSessionId);
      expect(await provider.status(first.providerSessionId)).toBe("missing");
      const replacement = await service.ensureSession(identity);
      expect(replacement.providerSessionId).not.toBe(first.providerSessionId);
      await provider.send(replacement.providerSessionId, "replacement", {
        requestId: "replacement",
      });
      expect(await provider.dispatchStatus(replacement.providerSessionId, "replacement")).toBe(
        "dispatched",
      );
    },
  );
});

test.each(["failed", "interrupted"] as const)(
  "workflow status exposes terminal %s outcomes",
  async (outcome) => {
    const { server, provider } = setup();
    const id = await provider.createSession("build", "failure");
    await provider.send(id, "work", { requestId: "failing" });
    server.finishRun(id, outcome);
    if (outcome === "failed")
      Object.assign(server.sessions.get(id)!.rows.at(-1)!, {
        error: { message: "Model unavailable" },
      });
    const observation = await readProviderStatus(provider, id);
    expect(observation).toMatchObject({
      status: "error",
      error: outcome === "failed" ? "Model unavailable" : "Query stopped by user.",
    });
    expect(await provider.activityBatch([id])).toEqual(new Map([[id, "idle"]]));
  },
);

import { afterEach, describe, expect, jest, test } from "bun:test";
import type { PublicReceipt } from "@orkestrator/protocol/public-api";
import type { PublicTranscriptPage } from "@orkestrator/protocol/public-api-resources";
import { cleanupSessionHarnesses, setActivity, setup } from "./test-provider.js";
import type { PublicApiHarness } from "./test-support.js";

/**
 * environment.launch driven renderer-free from persisted startup intent to
 * exactly one initial provider submission; transcript paging; and the
 * unqualified-provider path. Real storage, real Git worktrees, a controlled
 * provider.
 */

jest.setTimeout(60_000);
afterEach(cleanupSessionHarnesses);

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  timeoutMs = 20_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function receipt(harness: PublicApiHarness, operationId: string): Promise<PublicReceipt> {
  const response = await harness.call("run.get", { operationId });
  return response.receipt!;
}

describe("environment.launch", () => {
  test("setup, then exactly one initial prompt under the stable request ID, observed to completion", async () => {
    const { harness, service, stub } = await setup();
    const repository = await harness.createRepository("launch");
    const added = await harness.call<{ project: { id: string } }>(
      "project.add",
      { path: repository.projectPath },
      { requestId: "launch-add" },
    );
    if (!added.ok) throw new Error(added.error.message);
    const launched = await harness.call<{
      environment: { id: string };
      sessionId: string;
      runId: string;
    }>(
      "environment.launch",
      {
        projectId: added.result.project.id,
        type: "local",
        agent: "claude",
        prompt: "first task",
        name: "launched",
      },
      { requestId: "launch-1" },
    );
    if (!launched.ok) throw new Error(`${launched.error.code}: ${launched.error.message}`);
    const environmentId = launched.result.environment.id;
    const runId = launched.receipt!.operationId;

    // The backend owns the whole progression; no client or renderer drives it.
    const executing = await waitFor(
      () => receipt(harness, runId),
      (value) => value.stage === "executing",
    );
    expect(executing.dispatch?.state).toBe("accepted");
    expect(executing.resources.dispatchRequestId).toBe(
      `initial-prompt:${environmentId}:startup-agent`,
    );
    const initial = stub.sends.filter(
      (send) => send.requestId === executing.resources.dispatchRequestId,
    );
    expect(initial).toHaveLength(1);
    expect(initial[0]!.prompt).toContain("first task");

    // Replaying the launch key sends nothing again.
    const replay = await harness.call(
      "environment.launch",
      {
        projectId: added.result.project.id,
        type: "local",
        agent: "claude",
        prompt: "first task",
        name: "launched",
      },
      { requestId: "launch-1" },
    );
    expect(replay.receipt?.replayed).toBe(true);
    expect(
      stub.sends.filter((send) => send.requestId === executing.resources.dispatchRequestId),
    ).toHaveLength(1);

    stub.setStatus(async () => "idle");
    setActivity(service, "claude", "startup-agent", initial[0]!.sessionId, "idle", environmentId);
    const final = await waitFor(
      () => receipt(harness, runId),
      (value) => value.state === "succeeded",
    );
    expect(final.execution?.state).toBe("completed");
    await harness.commands.get("delete_environment")!({ environmentId }, harness.context);
  });
});

describe("session.transcript", () => {
  test("pages are ordered, bounded and continue through an older cursor", async () => {
    const { harness, stub } = await setup();
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "hello" },
      { requestId: "t-1" },
    );
    if (!started.ok) throw new Error(started.error.message);
    for (let index = 0; index < 12; index += 1) {
      stub.messages.push({
        id: `m-${index}`,
        role: index % 2 === 0 ? "user" : "assistant",
        content: `message ${index} ${"x".repeat(index === 11 ? 30_000 : 10)}`,
        createdAt: new Date(1_000 * index).toISOString(),
        parts:
          index === 3
            ? [
                {
                  type: "tool-call",
                  toolName: "Bash",
                  status: "completed",
                  input: { command: "rm -rf /secret" },
                },
              ]
            : [],
      });
    }
    const newest = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId: started.result.sessionId,
      limit: 5,
    });
    if (!newest.ok) throw new Error(`${newest.error.code}: ${newest.error.message}`);
    expect(newest.result.messages.map((message) => message.id)).toEqual([
      "m-7",
      "m-8",
      "m-9",
      "m-10",
      "m-11",
    ]);
    expect(newest.result.messages.at(-1)!.textTruncated).toBe(true);
    expect(newest.result.olderCursor).toBeDefined();
    expect(newest.result.token).toEqual(expect.any(String));
    const conditionalOlder = await harness.call("session.transcript", {
      sessionId: started.result.sessionId,
      limit: 5,
      before: newest.result.olderCursor,
      knownToken: newest.result.token,
    });
    expect(!conditionalOlder.ok && conditionalOlder.error.code).toBe("invalid-input");
    // The same valid cursor works without knownToken: rejection above must
    // enforce mutual exclusion rather than merely reject a malformed cursor.
    const older = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId: started.result.sessionId,
      limit: 5,
      before: newest.result.olderCursor,
    });
    if (!older.ok) throw new Error(older.error.message);
    expect(older.result.messages.map((message) => message.id)).toEqual([
      "m-2",
      "m-3",
      "m-4",
      "m-5",
      "m-6",
    ]);
    const tool = older.result.messages.find((message) => message.id === "m-3")!;
    expect(tool.parts[0]).toMatchObject({
      type: "tool-call",
      toolName: "Bash",
      detailOmitted: true,
    });
    expect(JSON.stringify(older)).not.toContain("rm -rf /secret");
    const invalid = await harness.call("session.transcript", {
      sessionId: started.result.sessionId,
      before: "not-a-cursor",
    });
    expect(!invalid.ok && invalid.error.code).toBe("invalid-input");
  });

  test("a still-current knownToken answers unchanged without the messages", async () => {
    const { harness, stub } = await setup();
    const capabilities = await harness.call<{ features: { transcriptKnownToken?: boolean } }>(
      "capabilities",
      {},
    );
    expect(capabilities.ok && capabilities.result.features.transcriptKnownToken).toBe(true);
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "hello" },
      { requestId: "t-known" },
    );
    if (!started.ok) throw new Error(started.error.message);
    const sessionId = started.result.sessionId;
    stub.messages.push({
      id: "m-0",
      role: "user",
      content: "secret words",
      createdAt: new Date(0).toISOString(),
      parts: [],
    });
    const first = await harness.call<PublicTranscriptPage>("session.transcript", { sessionId });
    if (!first.ok) throw new Error(`${first.error.code}: ${first.error.message}`);
    expect(first.result.messages.map((message) => message.id)).toEqual(["m-0"]);
    const token = first.result.token;
    expect(token).toEqual(expect.any(String));

    const same = await harness.call("session.transcript", { sessionId, knownToken: token });
    if (!same.ok) throw new Error(`${same.error.code}: ${same.error.message}`);
    expect(same.result).toEqual({ sessionId, status: "unchanged", token });
    expect(JSON.stringify(same)).not.toContain("secret words");

    // A token that is not current, and a moved transcript, both get the page.
    const stale = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      knownToken: "not-the-token",
    });
    expect(stale.ok && stale.result.messages.map((message) => message.id)).toEqual(["m-0"]);
    stub.messages.push({
      id: "m-1",
      role: "assistant",
      content: "reply",
      createdAt: new Date(1_000).toISOString(),
      parts: [],
    });
    const moved = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      knownToken: token,
    });
    if (!moved.ok) throw new Error(`${moved.error.code}: ${moved.error.message}`);
    expect(moved.result.messages.map((message) => message.id)).toEqual(["m-0", "m-1"]);
    expect(moved.result.token).not.toBe(token);
  });

  test("knownToken validates only the same newest-page limit; window history has no token", async () => {
    const { harness, stub } = await setup();
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "hello" },
      { requestId: "t-page-token" },
    );
    if (!started.ok) throw new Error(started.error.message);
    const sessionId = started.result.sessionId;
    for (let index = 0; index < 3; index += 1) {
      stub.messages.push({
        id: `page-${index}`,
        role: "assistant",
        content: `message ${index}`,
        createdAt: new Date(index * 1_000).toISOString(),
        parts: [],
      });
    }
    const narrow = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 1,
    });
    if (!narrow.ok) throw new Error(narrow.error.message);
    expect(narrow.result.messages.map((message) => message.id)).toEqual(["page-2"]);
    expect(narrow.result.token).toEqual(expect.any(String));
    const same = await harness.call("session.transcript", {
      sessionId,
      limit: 1,
      knownToken: narrow.result.token,
    });
    expect(same.ok && same.result).toEqual({
      sessionId,
      status: "unchanged",
      token: narrow.result.token,
    });

    const wide = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 100,
      knownToken: narrow.result.token,
    });
    if (!wide.ok) throw new Error(wide.error.message);
    expect(wide.result.messages.map((message) => message.id)).toEqual([
      "page-0",
      "page-1",
      "page-2",
    ]);
    expect(wide.result.token).toEqual(expect.any(String));
    expect(wide.result.token).not.toBe(narrow.result.token);
    const sameWide = await harness.call("session.transcript", {
      sessionId,
      limit: 100,
      knownToken: wide.result.token,
    });
    expect(sameWide.ok && sameWide.result).toEqual({
      sessionId,
      status: "unchanged",
      token: wide.result.token,
    });
    const smaller = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 1,
      knownToken: wide.result.token,
    });
    if (!smaller.ok) throw new Error(smaller.error.message);
    expect(smaller.result.messages.map((message) => message.id)).toEqual(["page-2"]);
    expect(smaller.result.token).toBe(narrow.result.token);

    let before = narrow.result.olderCursor;
    expect(before).toEqual(expect.any(String));
    for (const id of ["page-1", "page-0"]) {
      const older = await harness.call<PublicTranscriptPage>("session.transcript", {
        sessionId,
        limit: 1,
        before,
      });
      if (!older.ok) throw new Error(older.error.message);
      expect(older.result.messages.map((message) => message.id)).toEqual([id]);
      expect(older.result.token).toBeNull();
      before = older.result.olderCursor;
    }
    expect(before).toBeUndefined();
  });

  test("window pagination cannot certify incomplete history without a history cursor", async () => {
    const { harness } = await setup();
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "hello" },
      { requestId: "t-incomplete-window" },
    );
    if (!started.ok) throw new Error(started.error.message);
    const sessionId = started.result.sessionId;
    harness.commands.set("get_native_agent_transcript_update", async () => ({
      status: "snapshot",
      token: "partial-window",
      value: {
        messages: [0, 1, 2].map((index) => ({
          id: `partial-${index}`,
          role: "assistant",
          content: "fixture",
          parts: [],
          createdAt: null,
        })),
        freshness: "cached",
        historyEpoch: "partial-epoch",
        historyComplete: false,
        messageWindow: { truncated: true },
      },
    }));
    const newest = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 1,
    });
    if (!newest.ok) throw new Error(newest.error.message);
    let before = newest.result.olderCursor;
    for (const id of ["partial-1", "partial-0"]) {
      expect(before).toEqual(expect.any(String));
      const page = await harness.call<PublicTranscriptPage>("session.transcript", {
        sessionId,
        limit: 1,
        before,
      });
      if (!page.ok) throw new Error(page.error.message);
      expect(page.result.messages.map((message) => message.id)).toEqual([id]);
      expect(page.result.complete).toBe(false);
      expect(page.result.token).toBeNull();
      before = page.result.olderCursor;
    }
    expect(before).toBeUndefined();
  });

  test("a restart preview with no rows and no cursor is not complete", async () => {
    // Seen live (todo 0048 task 11): the first read after a backend restart
    // got a Claude bridge preview holding none of the conversation's rows,
    // with no history cursor. A missing cursor alone used to answer
    // `complete: true`, telling a client the conversation was empty.
    const { harness } = await setup();
    const started = await harness.call<{ sessionId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "claude", prompt: "hello" },
      { requestId: "t-preview" },
    );
    if (!started.ok) throw new Error(started.error.message);
    const sessionId = started.result.sessionId;
    const view = (historyComplete: boolean, messages: unknown[]) => ({
      status: "snapshot",
      token: `preview-${historyComplete}`,
      value: {
        messages,
        freshness: "cached",
        historyEpoch: "epoch:preview:1",
        historyComplete,
        messageWindow: { truncated: !historyComplete },
      },
    });
    let next = view(false, []);
    harness.commands.set("get_native_agent_transcript_update", async () => next);

    const preview = await harness.call<PublicTranscriptPage>("session.transcript", { sessionId });
    if (!preview.ok) throw new Error(`${preview.error.code}: ${preview.error.message}`);
    expect(preview.result).toMatchObject({ messages: [], freshness: "cached", complete: false });
    expect(preview.result.olderCursor).toBeUndefined();

    next = view(true, [{ id: "m-0", role: "user", content: "hello", createdAt: null, parts: [] }]);
    const hydrated = await harness.call<PublicTranscriptPage>("session.transcript", { sessionId });
    if (!hydrated.ok) throw new Error(`${hydrated.error.code}: ${hydrated.error.message}`);
    expect(hydrated.result.complete).toBe(true);
    expect(hydrated.result.messages.map((message) => message.id)).toEqual(["m-0"]);
  });
});

describe("unqualified providers", () => {
  test("a finished turn reports unsupported instead of claiming completion", async () => {
    const { harness, service, stub } = await setup("pi");
    await harness.storage.updateGlobalConfig({
      ...(await harness.storage.loadConfig()).global,
      enabledAgentPlatforms: ["claude", "codex", "opencode", "pi"],
    });
    const started = await harness.call<{ tabId: string; runId: string }>(
      "session.start",
      { environmentId: "env-1", agent: "pi", prompt: "task" },
      { requestId: "pi-1" },
    );
    if (!started.ok) throw new Error(`${started.error.code}: ${started.error.message}`);
    stub.setStatus(async () => "idle");
    setActivity(service, "pi", started.result.tabId, stub.sends[0]!.sessionId, "idle");
    const read = await receipt(harness, started.result.runId);
    expect(read.state).toBe("unknown");
    expect(read.execution?.state).toBe("unsupported");
    const capabilities = await harness.call<{ providers: Record<string, { completion: string }> }>(
      "capabilities",
      {},
    );
    if (!capabilities.ok) throw new Error("capabilities failed");
    expect(capabilities.result.providers.pi!.completion).toBe("unqualified");
    expect(capabilities.result.providers.claude!.completion).toBe("qualified");
  });
});

test("a workspace launch with no mounted renderer sends exactly one opening turn after replay", async () => {
  const { harness, stub } = await setup();
  const { projectPath } = await harness.createRepository("workspace");
  const added = await harness.call<{ project: { id: string } }>(
    "project.add",
    { path: projectPath },
    { requestId: "workspace-project" },
  );
  if (!added.ok) throw new Error(added.error.message);
  const projectId = added.result.project.id;
  const invoke = async (command: string, args: Record<string, unknown>) =>
    harness.commands.get(command)!(args, harness.context);
  const { namespace, installationId } = (await invoke("get_environment_work", {
    kind: "create",
    targetId: projectId,
  })) as { namespace: string; installationId: string };
  const args = {
    namespace,
    installationId,
    requestId: "workspace-launch",
    start: true,
    environmentType: "local",
    source: {
      kind: "create",
      projectId,
      name: "opened",
      initialPrompt: "first task",
      networkAccessMode: "restricted",
      portMappings: [],
      interactionMode: "interactive",
      initialPromptAttachments: [],
      pendingAgentLaunch: true,
      agentSettings: { defaultAgent: "claude", platforms: { claude: { mode: "native" } } },
    },
  };
  const { id } = (await invoke("launch_environment", args)) as { id: string };
  try {
    await waitFor(
      async () => stub.sends.length,
      (count) => count > 0,
    );
    expect(await invoke("launch_environment", args)).toMatchObject({ id });
    expect(stub.sends.map((send) => send.requestId)).toEqual([
      `initial-prompt:${id}:startup-agent`,
    ]);
    expect(stub.sends[0]?.prompt).toContain("first task");
  } finally {
    await invoke("delete_environment", { environmentId: id });
  }
});

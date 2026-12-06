/**
 * One backend observer round against an OpenCode 2.x environment (efficiency
 * 2005, T-2): the progressive transcript read, the state snapshot and the
 * pending-interaction list, started together as the native observer starts
 * them. An idle round reads the session once; a change is still seen within
 * one round, with the event stream connected and without it.
 */
import { withOpenCode2ObserverRound } from "./observer-round.js";
import { clearOpenCode2Revert, stageOpenCode2Revert } from "./revert.js";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { FakeOpenCode2Server } from "./fake-server.test-support.js";
import { OpenCode2Provider } from "./provider.js";
import { OpenCodeEnvironmentProvider } from "./environment-provider.js";

let server: FakeOpenCode2Server | undefined;
let environment: OpenCodeEnvironmentProvider | undefined;
let provider: OpenCode2Provider | undefined;
afterEach(async () => {
  await environment?.dispose();
  await provider?.dispose();
  server?.stop();
  environment = undefined;
  provider = undefined;
  server = undefined;
});

const WINDOW = { limit: 40, targetBytes: 256 * 1024, representation: "summary" as const };

async function until(check: () => Promise<boolean>, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("condition not met");
    await Bun.sleep(5);
  }
}

async function setup(live: boolean) {
  const fake = new FakeOpenCode2Server();
  const client = fake.client({ inProcess: true });
  let now = Date.now();
  const advanceClock = (ms: number) => {
    now += ms;
  };
  server = fake;
  environment = new OpenCodeEnvironmentProvider({
    connection: async () => ({
      baseUrl: "http://127.0.0.1:1",
      password: "pw",
      directory: "/work",
      generation: "g1",
    }),
    createProvider: () =>
      (provider = new OpenCode2Provider(client, {
        monitorEvents: live,
        now: () => now,
        monitorRetryMs: 5,
        stopSettleMs: 250,
        allowedModelProviders: async () => [],
      })),
  });
  const router = environment;
  const sessionId = await router.createSession("build", "observer");
  const userId = fake.pushRow(sessionId, { type: "user", text: "hello" });
  fake.pushRow(sessionId, { type: "assistant", content: [{ type: "text", text: "done" }] });
  let token: string | undefined;
  const round = () =>
    withOpenCode2ObserverRound(async (finishState) => {
      const [transcript, state] = await Promise.all([
        router.transcriptSnapshot(sessionId, {
          ...WINDOW,
          ...(token ? { knownSourceToken: token } : {}),
        }),
        router.sessionStateSnapshot(sessionId).finally(finishState),
        router.interactions.listPendingInteractions(sessionId),
      ]);
      if ("sourceToken" in transcript && transcript.sourceToken) token = transcript.sourceToken;
      return { transcript, state };
    });
  const sessionReads = () =>
    fake.calls.filter((call) => call.method === "GET" && call.path === `/api/session/${sessionId}`)
      .length;
  return { server: fake, client, sessionId, userId, round, sessionReads, advanceClock };
}

describe("OpenCode observer round", () => {
  test("an idle round with the event stream live reads the session once", async () => {
    const { server, round, sessionReads } = await setup(true);
    await round();
    // Settle on a token and a state view taken while the stream was live.
    await until(async () => {
      await round();
      return "unchanged" in (await round()).transcript;
    });
    server.calls.length = 0;
    const idle = await round();
    expect("unchanged" in idle.transcript).toBe(true);
    expect(sessionReads()).toBe(1);
    expect(
      server.calls.map((call) => `${call.method} ${call.path.split("/").slice(-1)[0]}`),
    ).toHaveLength(3);
    expect(provider!.stateViewReuses).toBeGreaterThan(0);
  });

  test("the next live round reconciles eventless Undo and Redo with one session read", async () => {
    const { server, sessionId, userId, round, sessionReads } = await setup(true);
    await until(async () => "unchanged" in (await round()).transcript);
    const oldEpoch = provider!.reads.transcript.historyEpoch(sessionId);
    const external = server.client();
    await stageOpenCode2Revert(external, sessionId, userId);
    server.calls.length = 0;
    const undone = await round();
    expect(undone.state.notices).toContainEqual(
      expect.objectContaining({ occurrenceId: `opencode-revert:${userId}:` }),
    );
    expect(undone.transcript).toMatchObject({ messages: [] });
    expect(provider!.reads.transcript.historyEpoch(sessionId)).not.toBe(oldEpoch);
    expect(sessionReads()).toBe(1);

    const undoEpoch = provider!.reads.transcript.historyEpoch(sessionId);
    await clearOpenCode2Revert(external, sessionId);
    server.calls.length = 0;
    const redone = await round();
    expect(redone.state.notices ?? []).toEqual([]);
    if ("unchanged" in redone.transcript) throw new Error("expected restored transcript");
    expect(redone.transcript.messages).toHaveLength(2);
    expect(redone.transcript.historyEpoch).not.toBe(undoEpoch);
    expect(sessionReads()).toBe(1);
  });

  test("an unchanged live round after 30 seconds checks the session without rereading the transcript", async () => {
    const { server, client, sessionId, round, sessionReads, advanceClock } = await setup(true);
    await until(async () => "unchanged" in (await round()).transcript);
    advanceClock(30_000);
    server.calls.length = 0;
    const list = spyOn(client, "listMessages");
    try {
      expect(await round()).toMatchObject({ transcript: { unchanged: true } });
      expect(sessionReads()).toBe(1);
      // State may read single-row run boundaries after its cache expires.
      expect(
        list.mock.calls.filter(
          ([id, options]) => id === sessionId && options?.limit === WINDOW.limit + 1,
        ),
      ).toHaveLength(0);
    } finally {
      list.mockRestore();
    }
  });

  test("with the stream live, a state change reaches the next round", async () => {
    const { server, sessionId, round } = await setup(true);
    await round();
    await until(async () => {
      await round();
      return "unchanged" in (await round()).transcript;
    });
    const before = (await round()).state;
    expect(before.title).not.toBe("Renamed");
    server.sessions.get(sessionId)!.title = "Renamed";
    server.sessions.get(sessionId)!.model = { providerID: "fixture", id: "fixture" };
    const reuses = provider!.stateViewReuses;
    expect(reuses).toBeGreaterThan(0);
    const revision = provider!.reads.transcript.revision(sessionId);
    server.emitEvent(sessionId, "session.updated", { sessionID: sessionId });
    // The event reaches the provider asynchronously; the first round after it
    // lands shows the change.
    await until(async () => provider!.reads.transcript.revision(sessionId) !== revision);
    const after = (await round()).state;
    expect(after.title).toBe("Renamed");
    expect(after.sessionModelId).toBe("fixture/fixture");
    expect(provider!.stateViewReuses).toBe(reuses);
  });

  test("with the stream down, every round re-reads and sees a change at once", async () => {
    const { server, sessionId, round, sessionReads } = await setup(false);
    await round();
    await round();
    server.calls.length = 0;
    server.sessions.get(sessionId)!.title = "Renamed";
    const next = await round();
    expect(next.state.title).toBe("Renamed");
    expect("unchanged" in next.transcript).toBe(false);
    expect(sessionReads()).toBe(1);
    expect(provider!.stateViewReuses).toBe(0);
  });

  test("a kept state view is not reused across a revision move without an event body", async () => {
    const { server, sessionId, round } = await setup(true);
    await round();
    await until(async () => {
      await round();
      return "unchanged" in (await round()).transcript;
    });
    server.sessions.get(sessionId)!.title = "Moved";
    // A sequence gap or any other lost-event signal moves the revision too.
    provider!.reads.transcript.invalidate(sessionId);
    expect((await round()).state.title).toBe("Moved");
  });
  test("retries a failed run boundary without waiting for a stream event", async () => {
    const { server, client, sessionId, round, advanceClock } = await setup(true);
    await until(async () => "unchanged" in (await round()).transcript);
    advanceClock(2_000);
    server.sessions.get(sessionId)!.running = true;
    provider!.reads.transcript.invalidate(sessionId);
    const original = client.listMessages.bind(client);
    const list = spyOn(client, "listMessages").mockImplementation(async (id, options) => {
      if (options?.type === "idle") throw new Error("fixture lost boundary read");
      return original(id, options);
    });
    try {
      const partial = await provider!.sessionState(sessionId);
      expect(partial.status).toBe("running");
      expect(partial.turnRunId).toBeUndefined();
    } finally {
      list.mockRestore();
    }
    expect((await provider!.sessionState(sessionId)).turnRunId).toBeTruthy();
  });

  test("a sequence gap for another session refreshes the cached view after REST job reconciliation", async () => {
    const { server, sessionId, round, advanceClock } = await setup(true);
    await until(async () => "unchanged" in (await round()).transcript);
    const other = await provider!.createSession("build", "other");
    const otherRevision = () => provider!.reads.transcript.revision(other);
    const initial = otherRevision();
    server.emitEvent(other, "session.updated");
    await until(async () => otherRevision() !== initial);
    server.emitJobEvents = false;
    const job = server.addBackgroundJob(sessionId, "image");
    // Prime the running job through REST, then warm a view at that version.
    server.skipDurableEvent(other);
    server.emitEvent(other, "session.updated");
    await until(
      async () =>
        (await provider!.sessionState(sessionId)).backgroundTasks?.some(
          (task) => task.id === job && task.status === "running",
        ) ?? false,
    );
    await provider!.sessionState(sessionId);
    const reuses = provider!.stateViewReuses;
    expect((await provider!.sessionState(sessionId)).backgroundTasks).toBeDefined();
    expect(provider!.stateViewReuses).toBe(reuses + 1);

    // Use a new gap window and a request completion barrier. No job event or
    // transcript change names the session whose state view is cached.
    const version = provider!.reads.transcript.revision(sessionId);
    const listed = server.backgroundJobs.find((entry) => entry.id === job)!;
    listed.status = "completed";
    listed.time.completed = Date.now();
    advanceClock(5_000);
    server.skipDurableEvent(other);
    server.emitEvent(other, "session.updated");
    await until(
      async () =>
        (await provider!.sessionState(sessionId)).backgroundTasks?.some(
          (task) => task.id === job && task.status === "completed",
        ) ?? false,
    );
    expect(provider!.reads.transcript.revision(sessionId)).toBe(version);
  });

  test("a local send invalidates a kept state before any event arrives", async () => {
    const { server, client, sessionId, round } = await setup(true);
    await until(async () => "unchanged" in (await round()).transcript);
    expect((await provider!.sessionState(sessionId)).status).toBe("idle");
    const send = spyOn(client, "prompt").mockImplementation(async (_id, input) => {
      server.sessions.get(sessionId)!.running = true;
      return { id: input.id!, type: "user", text: input.text, time: { created: Date.now() } };
    });
    try {
      await provider!.send(sessionId, "start", { requestId: "local-send" });
      expect((await provider!.sessionState(sessionId)).status).toBe("running");
    } finally {
      send.mockRestore();
    }
  });

  test("local Undo and Redo invalidate a warm transcript token with the stream live", async () => {
    const { sessionId, round } = await setup(true);
    await until(async () => "unchanged" in (await round()).transcript);
    const reads = provider!.reads;
    const options = { limit: 2, targetBytes: 1e6 };
    const original = await reads.transcriptSnapshot(sessionId, options);
    if ("unchanged" in original) throw new Error("expected initial transcript");
    expect(original.messages).toHaveLength(2);
    await provider!.performSessionAction(sessionId, { kind: "undo" });
    const undone = await reads.transcriptSnapshot(sessionId, {
      ...options,
      knownSourceToken: original.sourceToken,
    });
    if ("unchanged" in undone) throw new Error("expected transcript after Undo");
    expect(undone.messages).toEqual([]);
    expect(undone.historyEpoch).not.toBe(original.historyEpoch);
    await provider!.performSessionAction(sessionId, { kind: "redo" });
    const redone = await reads.transcriptSnapshot(sessionId, {
      ...options,
      knownSourceToken: undone.sourceToken,
    });
    if ("unchanged" in redone) throw new Error("expected transcript after Redo");
    expect(redone.messages).toEqual(original.messages);
    expect(redone.historyEpoch).not.toBe(undone.historyEpoch);
  });
});

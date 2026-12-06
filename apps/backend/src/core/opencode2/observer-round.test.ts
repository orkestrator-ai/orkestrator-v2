/**
 * One backend observer round against an OpenCode 2.x environment (efficiency
 * 2005, T-2): the progressive transcript read, the state snapshot and the
 * pending-interaction list, started together as the native observer starts
 * them. An idle round reads the session once; a change is still seen within
 * one round, with the event stream connected and without it.
 */
import { afterEach, describe, expect, test } from "bun:test";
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
  server = fake;
  environment = new OpenCodeEnvironmentProvider({
    connection: async () => ({
      baseUrl: "http://127.0.0.1:1",
      password: "pw",
      directory: "/work",
      generation: "g1",
    }),
    createProvider: () =>
      (provider = new OpenCode2Provider(fake.client({ inProcess: true }), {
        monitorEvents: live,
        monitorRetryMs: 5,
        stopSettleMs: 250,
        allowedModelProviders: async () => [],
      })),
  });
  const router = environment;
  const sessionId = await router.createSession("build", "observer");
  fake.pushRow(sessionId, { type: "user", text: "hello" });
  fake.pushRow(sessionId, { type: "assistant", text: "done" });
  let token: string | undefined;
  const round = async () => {
    const [transcript, state] = await Promise.all([
      router.transcriptSnapshot(sessionId, {
        ...WINDOW,
        ...(token ? { knownSourceToken: token } : {}),
      }),
      router.sessionStateSnapshot(sessionId),
      router.interactions.listPendingInteractions(sessionId),
    ]);
    if ("sourceToken" in transcript && transcript.sourceToken) token = transcript.sourceToken;
    return { transcript, state };
  };
  const sessionReads = () =>
    fake.calls.filter((call) => call.method === "GET" && call.path === `/api/session/${sessionId}`)
      .length;
  return { server: fake, sessionId, round, sessionReads };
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
    // The transcript's own read and the state round's one shared read.
    expect(sessionReads()).toBe(2);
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
});

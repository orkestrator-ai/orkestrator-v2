/**
 * OpenCode observer round (efficiency finding T-2): the OpenCode HTTP
 * requests one backend observer round makes for an idle session.
 *
 * A round is what the native-agent observer asks the environment's provider
 * for on each cadence tick: the progressive transcript read
 * (`transcriptSnapshot`, summary form, with the previous round's source
 * token) and the progressive state read (`sessionStateSnapshot` beside
 * `interactions.listPendingInteractions`), started together as
 * `progressive-transcript.ts` and `progressive-session-state.ts` start them.
 * The server is the repository's in-process OpenCode 2.x fake, so nothing
 * listens on a port, touches a profile or calls a model.
 */
import type { CaseDefinition, WorkloadContext, WorkloadDefinition } from "./harness.js";

type Json = Record<string, unknown>;

interface FakeServer {
  calls: Array<{ method: string; path: string }>;
  client(options?: { inProcess?: boolean }): unknown;
  pushRow(sessionId: string, row: Json & { type: string; id?: string }): string;
  emitEvent(sessionId: string, type: string, data: Json, durable?: boolean): void;
  stop(): void;
}

interface OpenCodeProvider {
  createSession(agent: string, title: string): Promise<string>;
  dispose(): Promise<void>;
  observationStreamLive?(): boolean;
}

interface EnvironmentProvider {
  transcriptSnapshot(sessionId: string, options: Json): Promise<Json>;
  sessionStateSnapshot(sessionId: string): Promise<Json>;
  interactions: { listPendingInteractions(sessionId: string): Promise<unknown> };
  dispose(): Promise<void>;
}

/** The live window the native projection asks for (`liveWindow`). */
const WINDOW = { limit: 40, targetBytes: 256 * 1024 } as const;

/** `GET /api/session/ses_x/form` → `GET /api/session/:id/form`. */
function route(method: string, path: string): string {
  const bare = path.split("?")[0]!;
  return `${method} ${bare.replace(/\/(ses|msg|prt|per|frm)_[A-Za-z0-9_-]+/g, "/:id")}`;
}

async function until(check: () => Promise<boolean>, ms = 5_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("the OpenCode event stream did not settle");
    await Bun.sleep(5);
  }
}

export async function openCodeObserverRoundWorkload(
  context: WorkloadContext,
): Promise<WorkloadDefinition> {
  const fakeModule = await context.loadOptional<{
    FakeOpenCode2Server: new () => FakeServer;
  }>("apps/backend/src/core/opencode2/fake-server.test-support.ts");
  const providerModule = await context.loadOptional<{
    OpenCode2Provider: new (client: unknown, dependencies: Json) => OpenCodeProvider;
  }>("apps/backend/src/core/opencode2/provider.ts");
  const environmentModule = await context.loadOptional<{
    OpenCodeEnvironmentProvider: new (dependencies: Json) => EnvironmentProvider;
  }>("apps/backend/src/core/opencode2/environment-provider.ts");
  const observer = await context.loadOptional<{
    withOpenCode2ObserverRound<T>(read: (finishState: () => void) => Promise<T>): Promise<T>;
  }>("apps/backend/src/core/opencode2/observer-round.ts");
  const unsupported =
    !fakeModule || !providerModule || !environmentModule
      ? "the OpenCode 2.x provider or its fake server does not exist at this revision"
      : undefined;

  const measure = async (live: boolean): Promise<Record<string, number>> => {
    const server = new fakeModule!.FakeOpenCode2Server();
    let provider: OpenCodeProvider | undefined;
    const environment = new environmentModule!.OpenCodeEnvironmentProvider({
      connection: async () => ({
        baseUrl: "http://127.0.0.1:1",
        password: "pw",
        directory: "/work",
        generation: "g1",
      }),
      createProvider: () =>
        (provider = new providerModule!.OpenCode2Provider(server.client({ inProcess: true }), {
          monitorEvents: live,
          monitorRetryMs: 5,
          stopSettleMs: 250,
          allowedModelProviders: async () => [],
        })),
    });
    try {
      // Created through the environment so the provider registers the session.
      const sessionId = await (
        environment as unknown as { createSession(...args: unknown[]): Promise<string> }
      ).createSession("build", "efficiency", {});
      server.pushRow(sessionId, { type: "user", text: "hello" });
      server.pushRow(sessionId, { type: "assistant", text: "done" });
      let token: string | undefined;
      const readRound = async (finishState?: () => void) => {
        const [transcript] = await Promise.all([
          environment.transcriptSnapshot(sessionId, {
            ...WINDOW,
            representation: "summary",
            ...(token ? { knownSourceToken: token } : {}),
          }),
          environment.sessionStateSnapshot(sessionId).finally(finishState),
          environment.interactions.listPendingInteractions(sessionId),
        ]);
        if (typeof transcript.sourceToken === "string") token = transcript.sourceToken;
        return transcript;
      };
      const round = () => (observer ? observer.withOpenCode2ObserverRound(readRound) : readRound());
      await round();
      if (live) {
        // Settle on a token minted while the stream was connected.
        await until(async () => {
          await round();
          return (await round()).unchanged === true;
        });
      } else {
        await round();
      }
      server.calls.length = 0;
      const answer = await round();
      const counters: Record<string, number> = {
        requests: server.calls.length,
        getSession: 0,
        transcriptUnchanged: answer.unchanged === true ? 1 : 0,
      };
      for (const call of server.calls) {
        const key = route(call.method, call.path);
        if (key === "GET /api/session/:id") counters.getSession! += 1;
        counters[`route.${key}`] = (counters[`route.${key}`] ?? 0) + 1;
      }
      return counters;
    } finally {
      await environment.dispose();
      await provider?.dispose();
      server.stop();
    }
  };

  const caseFor = (id: string, description: string, live: boolean): CaseDefinition => ({
    id,
    description,
    ...(unsupported
      ? { unsupportedReason: unsupported }
      : {
          repetitions: 3,
          run: async () => {
            const started = performance.now();
            const counters = await measure(live);
            return { counters, measuredMs: performance.now() - started };
          },
        }),
  });

  return {
    id: "q-opencode-observer-round",
    title: "OpenCode observer round: HTTP requests per idle round",
    findings: ["T-2"],
    fixture: { rows: 2, windowMessages: WINDOW.limit, windowTargetBytes: WINDOW.targetBytes },
    method:
      "Real OpenCodeEnvironmentProvider and OpenCode2Provider against the in-process OpenCode 2.x fake server. One idle round starts the progressive transcript read (summary, previous source token), the state snapshot and the pending-interaction list together, as the native observer does; the counters are the requests the fake server saw for that round, by method and route.",
    cases: [
      caseFor(
        "idle-stream-live",
        "an idle session after one settled round, with the event stream connected",
        true,
      ),
      caseFor(
        "idle-stream-down",
        "an idle session after one settled round, with no event stream",
        false,
      ),
    ],
  };
}

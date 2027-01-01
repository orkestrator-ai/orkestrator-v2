/**
 * A build whose provider stopped a step: what its error says, and how the step
 * goes on by itself once the reason has passed (`provider-recovery.ts`).
 */
import { describe, expect, setSystemTime, spyOn, test, afterEach } from "bun:test";
import type { BuildPipeline } from "@orkestrator/protocol/build-pipeline";
import {
  AmbiguousPromptDispatchError,
  PromptRejectedError,
  ProviderUnavailableError,
  type ProviderSessionObservation,
} from "./provider.js";
import { buildPipelineObligation } from "./scheduling.js";
import type { StepSignIn } from "./provider-recovery.js";
import {
  advanceUntil,
  fourReviewers,
  startInput,
  withPipeline,
  type FanoutProvider,
} from "./review-fanout-test-support.js";

type Failure = Partial<ProviderSessionObservation> & {
  error?: string;
  failureReason?: string;
  retryAfterMs?: number;
};
type Context = Parameters<Parameters<typeof withPipeline>[0]>[0];

const FIXED = "Claude ended the turn on an API error.";
const SIGNED_OUT: Failure = { error: FIXED, failureReason: "authentication" };
const OVERLOADED: Failure = { error: "API Error: 529 Overloaded" };

afterEach(() => setSystemTime());

/** A build in its Build step, whose session then answers what `state` holds. */
async function buildingStep(
  { service, read, provider }: Context,
  state: { failure: Failure | null; status?: "idle" | "running" | "missing" },
  options: { keepResults?: boolean } = {},
) {
  const started = await service.start(startInput());
  const building = await advanceUntil(service, read, started.id, "building");
  const session = building.sessions[building.currentSessionIndex]!;
  if (!options.keepResults) provider.structured = async () => null;
  spyOn(provider, "observeSession").mockImplementation(async (sessionId) =>
    sessionId === session.sdkSessionId && state.failure
      ? ({ status: "error", ...failed(state.failure) } as never)
      : { status: sessionId === session.sdkSessionId ? (state.status ?? "idle") : "idle" },
  );
  return { id: started.id, session, sent: () => sentTo(provider, session.sdkSessionId) };
}

/** `readProviderStatus` passes an observation's own fields through. */
const failed = (failure: Failure) => failure;

const sentTo = (provider: FanoutProvider, sessionId: string) =>
  provider.sent.filter((entry) => entry.sessionId === sessionId);

/** A machine's logins as the step sees them; `move` is an account switch. */
function accounts() {
  const state: StepSignIn = { ranOn: "a", next: "a", signedIn: false, busy: false };
  return {
    state,
    read: async () => ({ ...state }),
    move(next: string) {
      state.next = next;
      state.signedIn = true;
    },
    /** The bridge took the new login. */
    use() {
      state.ranOn = state.next;
    },
  };
}

const waitOf = (pipeline: BuildPipeline) => pipeline.providerRecovery?.pending;

describe("a step stopped by a signed-out account", () => {
  test("says so, waits without asking the provider, and goes on after an account move", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        const state = { failure: SIGNED_OUT as Failure | null };
        const step = await buildingStep(context, state);
        const before = step.sent().length;
        await service.advanceNow(step.id);

        let current = await read(step.id);
        expect(current.phase).toBe("failed");
        expect(current.error).toBe(
          "The build session failed: the Claude account is signed out. The build goes on by itself once this machine has a signed-in Claude account.",
        );
        expect(waitOf(current)).toMatchObject({ state: "account", agent: "claude", loginKey: "a" });
        expect(buildPipelineObligation(current)).toBe("account-wait");

        // Nothing changed: the build neither goes on nor writes.
        const { backendRevision } = current;
        await service.advanceNow(step.id);
        expect((await read(step.id)).backendRevision).toBe(backendRevision);
        // The new account is there, but other work still holds the old bridge.
        login.move("b");
        login.state.busy = true;
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("failed");

        login.state.busy = false;
        await service.advanceNow(step.id);
        current = await read(step.id);
        expect(current.phase).toBe("building");
        expect(current.error).toBeUndefined();
        expect(current.failureContext).toBeUndefined();
        expect(step.sent()).toHaveLength(before);

        // The bridge may still show the old error: it is not a second failure.
        await service.advanceNow(step.id);
        expect(step.sent()).toHaveLength(before + 1);
        expect(provider.sent.at(-1)?.prompt).toContain("has a usable account again");
        expect(provider.sent.at(-1)?.prompt).toContain("Do not start over");
        current = await read(step.id);
        expect(current.sessions).toHaveLength(1);
        expect(waitOf(current)).toBeUndefined();

        // Once per move: a working session is left alone.
        state.failure = null;
        Object.assign(state, { status: "running" });
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        expect(step.sent()).toHaveLength(before + 1);
      },
      { stepSignIn: login.read },
    );
  });

  test("a second sign-in of the same account counts, but only after it was seen signed out", async () => {
    const login = accounts();
    login.state.signedIn = true;
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        // Still the login that was refused, whatever its file claims.
        expect((await read(step.id)).phase).toBe("failed");
        login.move("a-signed-in-again");
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("building");
      },
      { stepSignIn: login.read },
    );
  });

  test("stays stopped once the limited number of accounts was refused", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        const before = step.sent().length;
        await service.advanceNow(step.id);
        for (const next of ["b", "c", "d"]) {
          login.move(next);
          await service.advanceNow(step.id);
          expect((await read(step.id)).phase).toBe("building");
          await service.advanceNow(step.id);
          login.use();
          await service.advanceNow(step.id);
          expect((await read(step.id)).phase).toBe("failed");
        }
        const current = await read(step.id);
        expect(current.error).toContain("the Claude account is signed out.");
        expect(current.error).toContain(
          "already went on 3 times after an account change and was refused each time, so the build stays stopped",
        );
        expect(waitOf(current)).toBeUndefined();
        expect(buildPipelineObligation(current)).toBeNull();
        login.move("e");
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("failed");
        expect(step.sent()).toHaveLength(before + 3);
      },
      { stepSignIn: login.read },
    );
  });

  test("a result submitted just before the error is taken, and nothing is sent again", async () => {
    await withPipeline(
      async (context) => {
        const { service, read, provider, workflowResults } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT }, { keepResults: true });
        const before = step.sent().length;
        const requestId = step.session.structuredRequestId!;
        const result = await provider.structured<unknown>(step.session.sdkSessionId, requestId);
        await workflowResults!.submit(
          { environmentId: "env-1", projectId: "project-1" },
          requestId,
          result?.ok ? result.value : undefined,
        );
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("reviewing");
        expect(step.sent()).toHaveLength(before);
      },
      { toolMode: true, toolKinds: ["review-preparation"] },
    );
  });

  test("a result found only when the step goes on is taken too", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        const original = provider.structured.bind(provider);
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        const before = step.sent().length;
        await service.advanceNow(step.id);
        login.move("b");
        await service.advanceNow(step.id);
        provider.structured = original;
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("reviewing");
        expect(step.sent()).toHaveLength(before);
      },
      { stepSignIn: login.read },
    );
  });

  test("asks the step's own bridge when this machine does not manage the login", async () => {
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        let signedIn = false;
        Object.assign(provider, {
          authStatus: async () => ({ state: signedIn ? "signed-in" : "signed-out" }),
        });
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("failed");
        signedIn = true;
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("building");
      },
      { stepSignIn: async () => null },
    );
  });

  test("a session that is gone starts the step again in a new one", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const state: { failure: Failure | null; status?: "missing" } = { failure: SIGNED_OUT };
        const step = await buildingStep(context, state);
        await service.advanceNow(step.id);
        login.move("b");
        state.failure = null;
        state.status = "missing";
        for (let pass = 0; pass < 5; pass += 1) await service.advanceNow(step.id);
        const current = await read(step.id);
        expect(current.phase).toBe("building");
        expect(current.sessions.at(-1)!.sdkSessionId).not.toBe(step.session.sdkSessionId);
      },
      { stepSignIn: login.read },
    );
  });

  test("a result handed in before the session went away is taken, and no step starts again", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, provider, workflowResults } = context;
        const state: { failure: Failure | null; status?: "missing" } = { failure: SIGNED_OUT };
        const step = await buildingStep(context, state, { keepResults: true });
        const before = step.sent().length;
        const builds = () => provider.created.filter(({ phase }) => phase === "build").length;
        const started = builds();
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("failed");

        const requestId = step.session.structuredRequestId!;
        const result = await provider.structured<unknown>(step.session.sdkSessionId, requestId);
        await workflowResults!.submit(
          { environmentId: "env-1", projectId: "project-1" },
          requestId,
          result?.ok ? result.value : undefined,
        );
        login.move("b");
        state.failure = null;
        state.status = "missing";
        const messages = provider.messages.bind(provider);
        provider.messages = async (sessionId, options) => {
          if (sessionId === step.session.sdkSessionId) throw new Error("session not found");
          return messages(sessionId, options);
        };
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("reviewing");
        expect(step.sent()).toHaveLength(before);
        expect(builds()).toBe(started);
      },
      { stepSignIn: login.read, toolMode: true, toolKinds: ["review-preparation"] },
    );
  });

  test("a login that could not be read when the step stopped is tried once it can be", async () => {
    const login = accounts();
    let readable = false;
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        const before = step.sent().length;
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        const waiting = await read(step.id);
        expect(waitOf(waiting)).toMatchObject({ state: "account" });
        expect(waitOf(waiting)).not.toHaveProperty("loginKey");

        // The user signed in to another account before the first readable look.
        readable = true;
        login.move("b");
        await service.advanceNow(step.id);
        expect((await read(step.id)).phase).toBe("building");
        await service.advanceNow(step.id);
        expect(step.sent()).toHaveLength(before + 1);

        // Refused again on that login: it is known now, so it is not tried twice.
        login.use();
        for (let pass = 0; pass < 4; pass += 1) await service.advanceNow(step.id);
        expect(waitOf(await read(step.id))).toMatchObject({ state: "account", loginKey: "b" });
        expect(step.sent()).toHaveLength(before + 1);
      },
      {
        stepSignIn: async () => {
          if (!readable) throw new Error("the login is locked");
          return login.read();
        },
      },
    );
  });

  test("a prompt the provider refused for the sign-in goes out itself, once", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        const send = provider.send.bind(provider);
        const attempts: string[] = [];
        provider.send = async (sessionId, prompt, options) => {
          attempts.push(prompt);
          if (!login.state.signedIn) {
            throw new PromptRejectedError("Claude isn't signed in. Run /login.", {
              signInRequired: true,
            });
          }
          return send(sessionId, prompt, options);
        };
        const { id } = await service.start(startInput());
        const failed = await advanceUntil(service, read, id, "failed");
        expect(failed.error).toBe(
          "The build session failed: the Claude account is signed out. Its message: Claude isn't signed in. Run /login. The build goes on by itself once this machine has a signed-in Claude account.",
        );
        expect(failed.failureContext?.phase).toBe("building");
        expect(waitOf(failed)).toMatchObject({ state: "account", loginKey: "a" });
        await service.advanceNow(id);
        expect(attempts).toHaveLength(1);

        provider.structured = async () => null;
        login.move("b");
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(id);
        expect((await read(id)).phase).toBe("building");
        expect(provider.sent).toHaveLength(1);
        expect(provider.sent[0]!.prompt).toBe(attempts[0]!);
        expect(attempts).toHaveLength(2);
        expect(provider.created.filter(({ phase }) => phase === "build")).toHaveLength(1);
      },
      { stepSignIn: login.read },
    );
  });

  test("a step whose session never opened starts once, in its own phase", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        const create = provider.createSession.bind(provider);
        provider.createSession = async (...args) => {
          if (!login.state.signedIn) throw new Error("Claude isn't signed in");
          return create(...args);
        };
        const { id } = await service.start(startInput());
        const failed = await advanceUntil(service, read, id, "failed");
        expect(failed.sessions).toHaveLength(0);
        expect(failed.failureContext?.phase).toBe("building");
        expect(waitOf(failed)).toMatchObject({ state: "account", agent: "claude" });
        expect(waitOf(failed)).not.toHaveProperty("sessionId");

        provider.structured = async () => null;
        login.move("b");
        await service.advanceNow(id);
        expect((await read(id)).phase).toBe("building");
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(id);
        const current = await read(id);
        expect(current.phase).toBe("building");
        expect(current.sessions).toHaveLength(1);
        expect(provider.created).toHaveLength(1);
        expect(provider.sent).toHaveLength(1);
        expect(waitOf(current)).toBeUndefined();
      },
      { stepSignIn: login.read },
    );
  });

  test("a stopped environment holds the wait, and a week ends it", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, storage } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        await service.advanceNow(step.id);
        login.move("b");
        await storage.updateEnvironment("env-1", { status: "stopped" });
        await service.advanceNow(step.id);
        expect(waitOf(await read(step.id))?.state).toBe("account");
        await storage.updateEnvironment("env-1", { status: "running" });
        setSystemTime(Date.now() + 8 * 24 * 60 * 60_000);
        await service.advanceNow(step.id);
        const current = await read(step.id);
        expect(current.phase).toBe("failed");
        expect(current.error).toContain("no longer waits for an account");
        expect(waitOf(current)).toBeUndefined();
      },
      { stepSignIn: login.read },
    );
  });

  test("a later build of the same ticket takes over, and a cancelled build stays cancelled", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read, storage } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        await service.advanceNow(step.id);
        const waiting = await read(step.id);
        await service.cancel(step.id);
        login.move("b");
        await service.advanceNow(step.id);
        const cancelled = await read(step.id);
        expect(cancelled.phase).toBe("failed");
        expect(waitOf(cancelled)).toBeUndefined();

        const record = (await storage.getBuildPipeline(step.id))!;
        await storage.saveBuildPipeline(
          step.id,
          waiting.projectId,
          waiting.environmentId,
          record.version,
          { ...waiting, backendRevision: record.revision + 1 },
          record.revision,
        );
        const later = { ...waiting, id: "later-build", createdAt: new Date().toISOString() };
        later.createdAt = new Date(Date.parse(waiting.createdAt) + 60_000).toISOString();
        later.backendRevision = 1;
        spyOn(storage, "listAllBuildPipelines").mockResolvedValue([
          { ...record, id: later.id, snapshot: later },
        ]);
        await service.advanceNow(step.id);
        const replaced = await read(step.id);
        expect(replaced.phase).toBe("failed");
        expect(replaced.error).toContain("no longer waits for an account");
      },
      { stepSignIn: login.read },
    );
  });

  test("Retry pressed just after the build went on by itself changes nothing", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, { failure: SIGNED_OUT });
        await service.advanceNow(step.id);
        login.move("b");
        await service.advanceNow(step.id);
        await service.retryStage(step.id);
        expect((await read(step.id)).sessions).toHaveLength(1);
      },
      { stepSignIn: login.read },
    );
  });
});

describe("a step stopped by an error that passes", () => {
  test("waits, goes on in the same session, and is not failed meanwhile", async () => {
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        const state = { failure: OVERLOADED as Failure | null };
        const step = await buildingStep(context, state);
        const before = step.sent().length;
        await service.advanceNow(step.id);
        let current = await read(step.id);
        expect(current.phase).toBe("building");
        expect(current.error).toBe(
          "The build session failed: Claude is overloaded or unavailable. Its message: API Error: 529 Overloaded. The step is tried again after 60 s (try 1 of 2).",
        );
        await service.advanceNow(step.id);
        expect(step.sent()).toHaveLength(before);

        setSystemTime(Date.now() + 61_000);
        await service.advanceNow(step.id);
        expect(step.sent()).toHaveLength(before + 1);
        expect(provider.sent.at(-1)?.prompt).toContain("could not answer for a moment");
        current = await read(step.id);
        expect(current.error).toBeUndefined();
        expect(current.providerRecovery).toMatchObject({ phase: "building", retries: 1 });
      },
      { providerRetryDelaysMs: [60_000, 120_000] },
    );
  });

  test("a restart does not resend a continuation nobody can say arrived", async () => {
    await withPipeline(
      async (context) => {
        const { service, createService, read, provider } = context;
        const step = await buildingStep(context, { failure: OVERLOADED });
        const before = step.sent().length;
        const send = provider.send.bind(provider);
        let attempts = 0;
        let lost = true;
        provider.journalIncomplete = true;
        provider.send = async (...args) => {
          attempts += 1;
          if (lost) throw new AmbiguousPromptDispatchError("no answer");
          return send(...args);
        };
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        expect(attempts).toBe(1);
        const journaled = (await read(step.id)).pendingPromptAttempt!;
        expect(journaled.dispatchingAt).toBeDefined();
        expect(journaled.sessionId).toBe(step.session.sdkSessionId);

        const restarted = createService();
        try {
          lost = false;
          for (let pass = 0; pass < 3; pass += 1) await restarted.advanceNow(step.id);
          expect(attempts).toBe(1);
          expect((await read(step.id)).pendingPromptAttempt?.requestId).toBe(journaled.requestId);

          // The bridge proves that it never took the prompt: now it may go.
          provider.journalIncomplete = false;
          await restarted.advanceNow(step.id);
          expect(attempts).toBe(2);
          expect(step.sent()).toHaveLength(before + 1);
          expect(provider.sent.at(-1)!.requestId).toBe(journaled.requestId);
          expect((await read(step.id)).pendingPromptAttempt).toBeUndefined();
        } finally {
          await restarted.shutdown();
        }
      },
      { providerRetryDelaysMs: [0] },
    );
  });

  test("fails after the last try, and says how often it was tried", async () => {
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, {
          failure: { error: "API Error: Unable to connect to API (ECONNRESET)" },
        });
        const before = step.sent().length;
        for (let pass = 0; pass < 6; pass += 1) await service.advanceNow(step.id);
        const current = await read(step.id);
        expect(current.phase).toBe("failed");
        expect(current.error).toContain("network error: Claude could not be reached.");
        expect(current.error).toContain("It was tried again 2 times without success.");
        expect(step.sent()).toHaveLength(before + 2);
      },
      { providerRetryDelaysMs: [0, 0] },
    );
  });

  test("waits as long as the provider asks, and not for hours", async () => {
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const state = {
          failure: { ...OVERLOADED, failureReason: "rate-limit", retryAfterMs: 90_000 } as Failure,
        };
        const step = await buildingStep(context, state);
        await service.advanceNow(step.id);
        const waited = await read(step.id);
        expect(Date.parse(waitOf(waited)!.retryAt!) - Date.now()).toBeGreaterThan(80_000);
        state.failure.retryAfterMs = 3 * 60 * 60_000;
        setSystemTime(Date.now() + 91_000);
        await service.advanceNow(step.id);
        await service.advanceNow(step.id);
        expect((await read(step.id)).error).toContain("asked to wait 180 min");
        expect((await read(step.id)).phase).toBe("failed");
      },
      { providerRetryDelaysMs: [0, 0] },
    );
  });

  test.each([
    ["billing", { error: FIXED, failureReason: "billing" }, "has a billing problem"],
    ["a refused request", { error: "API Error: 400 invalid request" }, "400 invalid request"],
    [
      "a used-up limit",
      { error: FIXED, failureReason: "usage-limit" },
      "the Claude account reached its usage limit.",
    ],
  ])("never tries %s again", async (_name, failure, words) => {
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, { failure });
        const before = step.sent().length;
        for (let pass = 0; pass < 3; pass += 1) await service.advanceNow(step.id);
        const current = await read(step.id);
        expect(current.phase).toBe("failed");
        expect(current.error).toContain(words);
        expect(step.sent()).toHaveLength(before);
      },
      { providerRetryDelaysMs: [0, 0] },
    );
  });

  test("a pause drops the planned try", async () => {
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const step = await buildingStep(context, { failure: OVERLOADED });
        await service.advanceNow(step.id);
        await service.pause(step.id);
        const current = await read(step.id);
        expect(current.phase).toBe("paused");
        expect(waitOf(current)).toBeUndefined();
      },
      { providerRetryDelaysMs: [60_000] },
    );
  });

  test("an unreachable bridge keeps its own reconnect handling", async () => {
    await withPipeline(async (context) => {
      const { service, read, provider } = context;
      const step = await buildingStep(context, { failure: null, status: "running" });
      spyOn(provider, "observeSession").mockImplementation(async () => {
        throw new ProviderUnavailableError("bridge down");
      });
      await service.advanceNow(step.id);
      const current = await read(step.id);
      expect(current.reconnectAttempt).toBeDefined();
      expect(current.providerRecovery).toBeUndefined();
    });
  });
});

describe("a review panel", () => {
  /** A panel whose consolidation session answers `failure` while it is set. */
  async function consolidating(
    { service, read, provider }: Context,
    state: { failure: Failure | null },
  ) {
    provider.runningConsolidation = true;
    const started = await service.start(startInput(fourReviewers()));
    let current = await read(started.id);
    for (let pass = 0; pass < 20 && !current.reviewFanout?.consolidation; pass += 1) {
      await service.advanceNow(started.id);
      current = await read(started.id);
    }
    const first = current.reviewFanout!.consolidation!;
    spyOn(provider, "observeSession").mockImplementation(async (sessionId) =>
      sessionId === first.providerSessionId && state.failure
        ? ({ status: "error", ...state.failure } as never)
        : { status: await provider.status(sessionId) },
    );
    return { id: started.id, first };
  }

  test("keeps every report when only its consolidation met an overloaded provider", async () => {
    await withPipeline(
      async (context) => {
        const { service, read, provider } = context;
        const { id, first } = await consolidating(context, { failure: OVERLOADED });
        const reviewers = provider.created.filter(({ phase }) => phase === "review").length;
        await service.advanceNow(id);
        expect((await read(id)).phase).toBe("reviewing");
        expect((await read(id)).error).toContain("Claude is overloaded or unavailable");
        for (let pass = 0; pass < 4; pass += 1) await service.advanceNow(id);
        const current = await read(id);
        expect(current.reviewFanout!.reviewers.every(({ status }) => status === "completed")).toBe(
          true,
        );
        expect(current.reviewFanout!.consolidation!.providerSessionId).not.toBe(
          first.providerSessionId,
        );
        // One new session: the consolidation. No reviewer ran again.
        expect(provider.created.filter(({ phase }) => phase === "review")).toHaveLength(
          reviewers + 1,
        );
      },
      { providerRetryDelaysMs: [0] },
    );
  });

  test("waits for an account with its reports kept", async () => {
    const login = accounts();
    await withPipeline(
      async (context) => {
        const { service, read } = context;
        const { id } = await consolidating(context, { failure: SIGNED_OUT });
        await service.advanceNow(id);
        let current = await read(id);
        expect(current.phase).toBe("failed");
        expect(current.error).toContain("the Claude account is signed out");
        login.move("b");
        for (let pass = 0; pass < 4; pass += 1) await service.advanceNow(id);
        current = await read(id);
        expect(current.phase).toBe("reviewing");
        expect(current.reviewFanout!.reviewers.every(({ status }) => status === "completed")).toBe(
          true,
        );
      },
      { stepSignIn: login.read },
    );
  });
});

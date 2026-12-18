import { describe, expect, mock, test } from "bun:test";
import { createCommandRegistry } from "../commands/registry.js";
import type { CommandContext } from "../commands/context.js";
import { NativeAgentResumeIdentityObserver } from "./resume-identity.js";
import { nativeAgentSessionResumeIdentity, type PersistedNativeAgentSession } from "../models.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";

const identity = {
  environmentId: "env-1",
  agent: "codex" as const,
  logicalSessionKey: "env-env-1:tab-resume",
};
const key = nativeAgentSessionStorageKey("env-1", "codex", identity.logicalSessionKey);

/** Real command teardown over the same storage and service as the projection. */
function teardown(context: Pick<CommandContext, "storage" | "nativeAgents">) {
  const recordTabSession = mock(async () => 1);
  const close = mock(async () => Response.json({ closed: true, missing: true }));
  const registry = createCommandRegistry({
    tabTeardown: {
      peekBridge: async () => ({ port: 4000, authToken: "test-token" }),
      fetch: close as unknown as typeof fetch,
    },
  });
  return {
    recordTabSession,
    close,
    run: async () =>
      registry.get("teardown_tab")!(
        { environmentId: "env-1", tabId: "tab-resume", kind: "codex-native" },
        {
          ...context,
          design: { recordTabSession },
          emit: () => undefined,
        } as unknown as CommandContext,
      ),
  };
}

describe("resume identity observation and teardown interleavings", () => {
  test("session state stays readable while a steer holds the session lease", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let resumableSessionId = "thread-steer";
    const stub = createProviderStub("codex", {
      sessionStateSnapshot: async () => ({ status: "running", resumableSessionId }),
    });
    stub.provider.activeSteerRun = async () => ({ state: "running", runId: "run-1" });
    stub.provider.steerStatus = async () => "unknown";
    stub.provider.performSessionAction = async () => {
      started.resolve();
      await release.promise;
      return { outcome: "unknown" };
    };
    await withService(
      { prefix: "ork-resume-steer-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = await service.ensureSession(identity);
        await storage.recordNativeAgentSessionResumeIdentity(
          key,
          session.providerSessionId,
          "thread-before",
        );
        const steer = service.steerMailInject({ ...identity, requestId: "steer-1", text: "mail" });
        const captures: string[] = [];
        const captureQueued = Promise.withResolvers<void>();
        const record = storage.recordNativeAgentSessionResumeIdentity.bind(storage);
        storage.recordNativeAgentSessionResumeIdentity = (...args) => {
          const written = record(...args);
          captures.push(args[2]);
          captureQueued.resolve();
          return written;
        };
        try {
          await started.promise;
          const state = service.getSessionStateUpdate({
            ...identity,
            viewVersion: 1,
            forceSnapshot: true,
          });
          await captureQueued.promise;
          // All remaining work uses the in-memory provider and the loaded queue.
          // Give those continuations a turn without releasing the write lease.
          expect(
            await Promise.race([
              state,
              new Promise((resolve) => setImmediate(() => resolve("blocked"))),
            ]),
          ).toMatchObject({
            status: "snapshot",
            value: { recoverableDispatch: { kind: "steer", requestId: "steer-1" } },
          });
          // Repeated polls while the same steer is blocked must not fill the
          // identity observer's 32-entry lane with copies of the same write.
          for (let poll = 0; poll < 40; poll++) {
            resumableSessionId = poll === 38 ? "thread-other" : "thread-steer";
            const next = await service.getSessionStateUpdate({
              ...identity,
              viewVersion: 1,
              forceSnapshot: true,
            });
            expect(next.status).toBe("snapshot");
          }
          expect(captures).toEqual(["thread-steer", "thread-other", "thread-steer"]);
        } finally {
          release.resolve();
          await steer;
        }
        const saved = await storage.getNativeAgentSessionAfterMutations(key);
        expect(saved && nativeAgentSessionResumeIdentity(saved)).toBe("thread-steer");
        expect(saved?.pendingSteer?.requestId).toBe("steer-1");
        const recovery = { ...identity, requestId: "steer-1" };
        expect(await service.retryRecoverableDispatch(recovery)).toMatchObject({
          outcome: "unknown",
          requestId: "steer-1",
        });
        expect(await service.discardRecoverableDispatch(recovery)).toEqual({ discarded: true });
        const refreshed = await service.getSessionStateUpdate({
          ...identity,
          viewVersion: 1,
          forceSnapshot: true,
        });
        expect(refreshed.status).toBe("snapshot");
        if (refreshed.status === "snapshot") {
          expect(refreshed.value.turn.phase).toBe("running");
          expect(refreshed.value.recoverableDispatch).toBeUndefined();
        }
      },
    );
  });

  test("a steer that starts during the state snapshot neither blocks nor hides the read", async () => {
    const snapshotStarted = Promise.withResolvers<void>();
    const snapshotRelease = Promise.withResolvers<void>();
    const steerStarted = Promise.withResolvers<void>();
    const steerRelease = Promise.withResolvers<void>();
    let pauseSnapshot = false;
    const stub = createProviderStub("codex", {
      sessionStateSnapshot: async () => {
        if (pauseSnapshot) {
          pauseSnapshot = false;
          snapshotStarted.resolve();
          await snapshotRelease.promise;
        }
        return { status: "running", resumableSessionId: "thread-steer" };
      },
    });
    stub.provider.activeSteerRun = async () => ({ state: "running", runId: "run-1" });
    stub.provider.steerStatus = async () => "unknown";
    stub.provider.performSessionAction = async () => {
      steerStarted.resolve();
      await steerRelease.promise;
      return { outcome: "unknown" };
    };
    await withService(
      { prefix: "ork-resume-steer-during-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = await service.ensureSession(identity);
        await storage.recordNativeAgentSessionResumeIdentity(
          key,
          session.providerSessionId,
          "thread-before",
        );
        const forced = { ...identity, viewVersion: 1 as const, forceSnapshot: true };
        // The session loaded by this read has no parked steer yet.
        pauseSnapshot = true;
        const state = service.getSessionStateUpdate(forced);
        await snapshotStarted.promise;
        const steer = service.steerMailInject({ ...identity, requestId: "steer-2", text: "mail" });
        try {
          await steerStarted.promise;
          snapshotRelease.resolve();
          // A bound only for the failure: a blocked read would wait for delivery.
          let bound: ReturnType<typeof setTimeout> | undefined;
          const blocked = new Promise((resolve) => {
            bound = setTimeout(() => resolve("blocked"), 1_000);
          });
          // The read answers while delivery still holds the lease, and it
          // shows the request that now blocks the composer.
          expect(await Promise.race([state, blocked])).toMatchObject({
            status: "snapshot",
            value: { recoverableDispatch: { kind: "steer", requestId: "steer-2" } },
          });
          expect(
            await Promise.race([service.getSessionStateUpdate(forced), blocked]),
          ).toMatchObject({
            status: "snapshot",
            value: { recoverableDispatch: { kind: "steer", requestId: "steer-2" } },
          });
          clearTimeout(bound);
        } finally {
          snapshotRelease.resolve();
          steerRelease.resolve();
          await steer;
        }
        const saved = await storage.getNativeAgentSessionAfterMutations(key);
        expect(saved && nativeAgentSessionResumeIdentity(saved)).toBe("thread-steer");
      },
    );
  });

  test("a state read that loaded a parked steer cannot answer the refresh after its discard", async () => {
    const snapshotStarted = Promise.withResolvers<void>();
    const snapshotRelease = Promise.withResolvers<void>();
    let pauseSnapshot = false;
    const stub = createProviderStub("codex", {
      sessionStateSnapshot: async () => {
        if (pauseSnapshot) {
          pauseSnapshot = false;
          snapshotStarted.resolve();
          await snapshotRelease.promise;
        }
        return { status: "running", resumableSessionId: "thread-discard" };
      },
    });
    stub.provider.activeSteerRun = async () => ({ state: "running", runId: "run-1" });
    stub.provider.steerStatus = async () => "unknown";
    stub.provider.performSessionAction = async () => ({ outcome: "unknown" });
    await withService(
      { prefix: "ork-resume-discard-", provider: async () => stub.provider },
      async ({ service }) => {
        await service.ensureSession(identity);
        await service.steerMailInject({ ...identity, requestId: "steer-3", text: "mail" });
        const forced = { ...identity, viewVersion: 1 as const, forceSnapshot: true };
        pauseSnapshot = true;
        const stale = service.getSessionStateUpdate(forced);
        await snapshotStarted.promise;
        try {
          expect(
            await service.discardRecoverableDispatch({ ...identity, requestId: "steer-3" }),
          ).toEqual({ discarded: true });
          const refresh = service.getSessionStateUpdate(forced);
          snapshotRelease.resolve();
          for (const answer of await Promise.all([refresh, stale])) {
            expect(answer.status).toBe("snapshot");
            if (answer.status === "snapshot") {
              expect(answer.value.recoverableDispatch).toBeUndefined();
            }
          }
        } finally {
          snapshotRelease.resolve();
          await stale.catch(() => undefined);
        }
      },
    );
  });

  test("a deferred capture skips only an identical write that is still queued", async () => {
    {
      const session = { key, providerSessionId: "provider-1" } as PersistedNativeAgentSession;
      const writes: Array<{ id: string; done: ReturnType<typeof Promise.withResolvers<void>> }> =
        [];
      const observer = new NativeAgentResumeIdentityObserver({
        recordNativeAgentSessionResumeIdentity: (_key: string, _provider: string, id: string) => {
          const done = Promise.withResolvers<void>();
          writes.push({ id, done });
          return done.promise as never;
        },
      } as never);
      const read = (resumableSessionId: string | undefined, status = "running") =>
        observer.read(session, async () => ({ status, resumableSessionId }), {
          deferCapture: () => true,
        });
      await read("thread-A");
      // A missing or blank capture writes nothing, so the queued A still covers.
      await read(undefined, "missing");
      await read("   ");
      await read("thread-A");
      expect(writes.map((write) => write.id)).toEqual(["thread-A"]);
      // Once that write lands, the next identical capture is a new write.
      writes[0]!.done.resolve();
      await writes[0]!.done.promise;
      await Promise.resolve();
      await read("thread-A");
      expect(writes.map((write) => write.id)).toEqual(["thread-A", "thread-A"]);
      // An identity read that is not deferred always writes, and resets the marker.
      const awaited = observer.read(session, async () => ({
        status: "running",
        resumableSessionId: "thread-A",
      }));
      await Promise.resolve();
      await read("thread-A");
      for (const write of writes) write.done.resolve();
      await awaited;
      expect(writes.map((write) => write.id)).toEqual([
        "thread-A",
        "thread-A",
        "thread-A",
        "thread-A",
      ]);
    }
  });

  test("teardown waits for an observed identity queued behind a provider mutation", async () => {
    let missing = false;
    const stub = createProviderStub("codex", {
      sessionStateSnapshot: async () => ({
        status: missing ? "missing" : "idle",
        resumableSessionId: "thread-queued",
      }),
    });
    await withService(
      { prefix: "ork-resume-queued-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = await service.ensureSession(identity);
        const leased = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const captureQueued = Promise.withResolvers<void>();
        const teardownQueued = Promise.withResolvers<void>();
        const record = storage.recordNativeAgentSessionResumeIdentity.bind(storage);
        const read = storage.getNativeAgentSessionAfterMutations.bind(storage);
        storage.recordNativeAgentSessionResumeIdentity = (...args) => {
          const pending = record(...args);
          captureQueued.resolve();
          return pending;
        };
        storage.getNativeAgentSessionAfterMutations = (...args) => {
          const pending = read(...args);
          teardownQueued.resolve();
          return pending;
        };
        const mutation = storage.updateNativeAgentSessionControls(
          key,
          session.providerSessionId,
          {},
          async () => {
            leased.resolve();
            await release.promise;
          },
        );
        const closing = teardown({ storage, nativeAgents: service });
        let stateSettled = false;
        let state: Promise<unknown> | undefined;
        let close: Promise<unknown> | undefined;
        try {
          await leased.promise;
          state = service.getSessionStateUpdate({ ...identity, viewVersion: 1 }).then((result) => {
            stateSettled = true;
            return result;
          });
          await captureQueued.promise;
          missing = true;
          close = closing.run();
          await teardownQueued.promise;
          expect(stateSettled).toBe(false);
          expect(closing.close).not.toHaveBeenCalled();
        } finally {
          release.resolve();
          await Promise.all([mutation, state, close]);
        }
        expect(closing.recordTabSession).toHaveBeenCalledWith({
          environmentId: "env-1",
          tabId: "tab-resume",
          platform: "codex",
          providerSessionId: "thread-queued",
        });
        expect(await storage.getNativeAgentSession(key)).toBeNull();
        expect(closing.close).toHaveBeenCalledTimes(1);
      },
    );
  });

  test("a full projection delayed by metadata cannot replace a newer progressive thread", async () => {
    const metadataStarted = Promise.withResolvers<void>();
    const releaseMetadata = Promise.withResolvers<void>();
    let missing = false;
    const stub = createProviderStub("codex", {
      interactiveSnapshot: async () => ({
        status: "idle",
        messages: [],
        resumableSessionId: "thread-A",
      }),
      sessionStateSnapshot: async () => ({
        status: missing ? "missing" : "idle",
        resumableSessionId: "thread-B",
      }),
      slashCommands: async () => {
        metadataStarted.resolve();
        await releaseMetadata.promise;
        return [];
      },
    });
    await withService(
      { prefix: "ork-resume-metadata-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        const full = service.getProjection(identity);
        try {
          await metadataStarted.promise;
          await service.getSessionStateUpdate({ ...identity, viewVersion: 1 });
          const current = await storage.getNativeAgentSession(key);
          expect(current && nativeAgentSessionResumeIdentity(current)).toBe("thread-B");
        } finally {
          releaseMetadata.resolve();
          await full;
        }
        const current = await storage.getNativeAgentSession(key);
        expect(current && nativeAgentSessionResumeIdentity(current)).toBe("thread-B");
        missing = true;
        const closing = teardown({ storage, nativeAgents: service });
        await closing.run();
        expect(closing.recordTabSession).toHaveBeenCalledWith(
          expect.objectContaining({ providerSessionId: "thread-B" }),
        );
      },
    );
  });

  test("snapshot reads and captures serialize even when the older read is still in flight", async () => {
    const stub = createProviderStub("codex");
    await withService(
      { prefix: "ork-resume-read-order-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        const session = (await storage.getNativeAgentSession(key))!;
        const release = Promise.withResolvers<void>();
        const observer = new NativeAgentResumeIdentityObserver(storage);
        const secondRead = mock(async () => ({ status: "idle", resumableSessionId: "thread-B" }));
        const full = observer.read(session, async () => {
          await release.promise;
          return { status: "idle", resumableSessionId: "thread-A" };
        });
        const progressive = observer.read(session, secondRead);
        try {
          expect(secondRead).not.toHaveBeenCalled();
        } finally {
          release.resolve();
          await Promise.all([full, progressive]);
        }
        expect(secondRead).toHaveBeenCalledTimes(1);
        const current = await storage.getNativeAgentSession(key);
        expect(current && nativeAgentSessionResumeIdentity(current)).toBe("thread-B");
        // A failed source does not poison the lane or retain its queue entry.
        await expect(
          observer.read(session, async () => {
            throw new Error("read failed");
          }),
        ).rejects.toThrow("read failed");
        await observer.read(session, async () => ({
          status: "idle",
          resumableSessionId: "thread-C",
        }));
        const recovered = await storage.getNativeAgentSession(key);
        expect(recovered && nativeAgentSessionResumeIdentity(recovered)).toBe("thread-C");
      },
    );
  });
});

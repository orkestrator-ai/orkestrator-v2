import { expect, mock, spyOn, test } from "bun:test";
import type { NativeAgentControlUpdate } from "@orkestrator/protocol/native-agent";
import { codexConnection, httpProvider } from "../agent-provider-test-support.js";
import { nativeAgentSessionResumeIdentity } from "../models.js";
import type { StorageService } from "../storage/index.js";
import { nativeAgentSessionStorageKey } from "./service.js";
import {
  createProviderStub,
  waitForCondition,
  withService,
} from "./service-projection-test-support.js";

const tab = {
  environmentId: "env-1",
  agent: "codex" as const,
  logicalSessionKey: "env-env-1:codex-tab",
};
const tabKey = nativeAgentSessionStorageKey(tab.environmentId, tab.agent, tab.logicalSessionKey);

/** Fails instead of hanging when `pending` waits on something it should not. */
async function within<T>(pending: Promise<T>, ms = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Still waiting after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([pending, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Counts session lookups that have answered "no mapping yet". An ensure reads
 * the mapping twice before it can wait for a creation in flight (trusted input,
 * then the lookup after resolving its provider), so two answered empty reads
 * per caller mean it has reached that wait.
 */
function emptyLookups(storage: StorageService) {
  const read = storage.getNativeAgentSession.bind(storage);
  let empty = 0;
  const spy = spyOn(storage, "getNativeAgentSession").mockImplementation(async (key) => {
    const session = await read(key);
    if (!session && key === tabKey) empty += 1;
    return session;
  });
  return {
    get count() {
      return empty;
    },
    restore: () => spy.mockRestore(),
  };
}

test("a Codex tab racing the opening prompt connects before the first send completes", async () => {
  const created = Promise.withResolvers<string>();
  const accepted = Promise.withResolvers<void>();
  const { provider, requests } = httpProvider((url) => {
    if (url.endsWith("/runtime-health")) return Response.json({ summary: {}, notices: [] });
    if (url.endsWith("/config")) return Response.json({ model: "gpt-held" });
    return Response.json({ status: "idle" });
  }, codexConnection);
  const stub = createProviderStub("codex", {
    createSession: async () => created.promise,
    send: async () => accepted.promise,
    sessionStateSnapshot: provider.sessionStateSnapshot!.bind(provider),
  });
  const resolveModel = mock(async () => ({ modelId: "gpt-offered" }));
  stub.provider.resolveDefaultModel = resolveModel;
  await withService(
    { prefix: "codex-tab-start-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const lookups = emptyLookups(storage);
      const creates = spyOn(storage, "getOrCreateNativeAgentSession");
      const dispatch = service.dispatchPrompt({
        ...tab,
        model: "gpt-held",
        prompt: "start",
        requestId: "first",
      });
      try {
        await waitForCondition(() => stub.createSession.mock.calls.length === 1);
        const before = lookups.count;
        const tabs = Promise.all([service.ensureSession(tab), service.ensureSession(tab)]);
        // Both tabs have found no mapping and are waiting for the creation.
        await waitForCondition(() => lookups.count >= before + 4);
        created.resolve("provider-session");
        await waitForCondition(() => stub.send.mock.calls.length === 1);
        await waitForCondition(() => stub.registerSession.mock.calls.length >= 2);
        for (const session of await tabs) {
          expect(session.providerSessionId).toBe("provider-session");
          expect(session.controls?.modelId).toBe("gpt-held");
        }
        expect(resolveModel).not.toHaveBeenCalled();
        expect(creates).toHaveBeenCalledTimes(1);
        expect(stub.createSession).toHaveBeenCalledTimes(1);
        const state = await service.getSessionStateUpdate({ ...tab, viewVersion: 1 });
        expect(state).toMatchObject({
          status: "snapshot",
          value: { connection: "connected", runtimeHealthAuthoritative: false },
        });
        expect(requests.some(({ url }) => url.endsWith("/runtime-health"))).toBe(false);
      } finally {
        created.resolve("provider-session");
        accepted.resolve();
        await dispatch;
        lookups.restore();
        creates.mockRestore();
      }
      const ready = await service.getSessionStateUpdate({
        ...tab,
        viewVersion: 1,
        forceSnapshot: true,
      });
      expect(ready).toMatchObject({
        status: "snapshot",
        value: { runtimeHealthAuthoritative: true },
      });
      expect(requests.some(({ url }) => url.endsWith("/runtime-health"))).toBe(true);
    },
  );
});

test("a failed Codex create leaves the tab free to try again", async () => {
  let attempts = 0;
  const stub = createProviderStub("codex", {
    createSession: async () => {
      if (++attempts === 1) throw new Error("create unavailable");
      return "replacement";
    },
  });
  await withService(
    { prefix: "codex-tab-retry-", provider: async () => stub.provider },
    async ({ service }) => {
      await expect(service.ensureSession(tab)).rejects.toThrow("create unavailable");
      await expect(service.ensureSession(tab)).resolves.toMatchObject({
        providerSessionId: "replacement",
      });
      expect(attempts).toBe(2);
    },
  );
});

test("the opening state read answers before the send while its thread identity is stored in order", async () => {
  const accepted = Promise.withResolvers<void>();
  const { provider, requests } = httpProvider((url) => {
    if (url.endsWith("/runtime-health")) return Response.json({ summary: {}, notices: [] });
    if (url.endsWith("/config")) return Response.json({ model: "gpt-held" });
    // Codex has attached its thread before turn/start has been acknowledged.
    return Response.json({ status: "running", threadId: "thread-1" });
  }, codexConnection);
  const stub = createProviderStub("codex", {
    send: async () => accepted.promise,
    sessionStateSnapshot: provider.sessionStateSnapshot!.bind(provider),
  });
  await withService(
    { prefix: "codex-tab-thread-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const session = await service.ensureSession({ ...tab, model: "gpt-held" });
      const dispatch = service.dispatchPrompt({
        ...tab,
        model: "gpt-held",
        prompt: "start",
        requestId: "first",
      });
      let afterMutations: ReturnType<typeof storage.getNativeAgentSessionAfterMutations>;
      try {
        await waitForCondition(() => stub.send.mock.calls.length === 1);
        const state = await within(service.getSessionStateUpdate({ ...tab, viewVersion: 1 }));
        expect(state).toMatchObject({
          status: "snapshot",
          value: { connection: "connected", runtimeHealthAuthoritative: false },
        });
        // The identity is queued behind the send's lease, not yet written...
        const unwritten = await storage.getNativeAgentSession(session.key);
        expect(unwritten && nativeAgentSessionResumeIdentity(unwritten)).not.toBe("thread-1");
        // ...but ahead of anything queued after the read answered, as teardown is.
        afterMutations = storage.getNativeAgentSessionAfterMutations(session.key);
      } finally {
        accepted.resolve();
        await dispatch;
      }
      const observed = await afterMutations;
      expect(observed && nativeAgentSessionResumeIdentity(observed)).toBe("thread-1");
      expect(requests.some(({ url }) => url.endsWith("/runtime-health"))).toBe(false);
    },
  );
});

test("an opening prompt's reasoning effort wins over the tab default that created the session", async () => {
  const lookup = Promise.withResolvers<void>();
  const order: string[] = [];
  const stub = createProviderStub("codex", {
    updateInteractiveControls: async (_id: string, update: NativeAgentControlUpdate) => {
      order.push(`config:${update.modelId}:${update.reasoningId}`);
      return undefined;
    },
    send: async () => {
      order.push("send");
    },
  });
  const resolveModel = mock(async (modelId: string | undefined) => {
    await lookup.promise;
    return { modelId: modelId ?? "gpt-m" };
  });
  stub.provider.resolveDefaultModel = resolveModel;
  await withService(
    { prefix: "codex-tab-effort-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const lookups = emptyLookups(storage);
      // The tab resolves its default model at its default effort.
      const tabSession = service.ensureSession({
        ...tab,
        model: "gpt-m",
        modelSource: "default",
        reasoningEffort: "low",
      });
      let dispatch: ReturnType<typeof service.dispatchPrompt> | undefined;
      try {
        await waitForCondition(() => resolveModel.mock.calls.length === 1);
        const before = lookups.count;
        // The launch names the same model at another effort.
        dispatch = service.dispatchPrompt({
          ...tab,
          model: "gpt-m",
          reasoningEffort: "high",
          prompt: "start",
          requestId: "first",
        });
        await waitForCondition(() => lookups.count >= before + 2);
      } finally {
        lookup.resolve();
        lookups.restore();
      }
      await tabSession;
      await dispatch;
      expect(stub.createSession).toHaveBeenCalledTimes(1);
      expect(order).toEqual(["config:gpt-m:high", "send"]);
      expect((await storage.getNativeAgentSession(tabKey))?.controls).toMatchObject({
        modelId: "gpt-m",
        reasoningId: "high",
      });
    },
  );
});

test("callers waiting on a failed Codex create share one retry", async () => {
  const failing = Promise.withResolvers<void>();
  const retryLookup = Promise.withResolvers<void>();
  let attempts = 0;
  const stub = createProviderStub("codex", {
    createSession: async () => {
      if (++attempts > 1) return "replacement";
      await failing.promise;
      throw new Error("create unavailable");
    },
  });
  const resolveModel = mock(async (_modelId: string | undefined) => {
    if (resolveModel.mock.calls.length > 1) await retryLookup.promise;
    return { modelId: "gpt-offered" };
  });
  stub.provider.resolveDefaultModel = resolveModel;
  await withService(
    { prefix: "codex-tab-shared-retry-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const lookups = emptyLookups(storage);
      const first = service.ensureSession(tab);
      const firstOutcome = first.then(
        () => undefined,
        (error: unknown) => error,
      );
      let waiters: Promise<unknown>[] = [];
      let creates: ReturnType<typeof spyOn> | undefined;
      try {
        await waitForCondition(() => stub.createSession.mock.calls.length === 1);
        const before = lookups.count;
        waiters = [service.ensureSession(tab), service.ensureSession(tab)].map((pending) =>
          pending.catch((error: unknown) => error),
        );
        await waitForCondition(() => lookups.count >= before + 4);
        creates = spyOn(storage, "getOrCreateNativeAgentSession");
        failing.resolve();
        expect(await firstOutcome).toMatchObject({ message: "create unavailable" });
        // One waiter starts the retry, the other finds it in flight. The retry is
        // held in its model lookup, so nothing has reached storage yet.
        await waitForCondition(() => resolveModel.mock.calls.length === 2);
        await waitForCondition(() => lookups.count >= before + 6);
        // Whether the second waiter started a retry of its own is checked once
        // every waiter has settled, below, rather than after a fixed sleep.
        expect(creates).not.toHaveBeenCalled();
      } finally {
        failing.resolve();
        retryLookup.resolve();
        lookups.restore();
      }
      for (const session of await Promise.all(waiters)) {
        expect(session).toMatchObject({ providerSessionId: "replacement" });
      }
      // With every caller settled, a waiter that had started its own retry
      // would show as a third model lookup or a second create.
      expect(resolveModel).toHaveBeenCalledTimes(2);
      expect(creates).toHaveBeenCalledTimes(1);
      expect(attempts).toBe(2);
      // The first attempt and the one shared retry: no waiter looked up again.
      expect(resolveModel).toHaveBeenCalledTimes(2);
      creates?.mockRestore();
    },
  );
});

test("runtime health is deferred only for the opening send of a session with no thread yet", async () => {
  const held: Array<() => void> = [];
  const reads = mock(async (_id: string, _options?: { deferRuntimeHealth?: boolean }) => ({
    status: "running" as const,
  }));
  const stub = createProviderStub("codex", {
    send: async () => {
      await new Promise<void>((resolve) => held.push(resolve));
    },
    sessionStateSnapshot: reads,
  });
  await withService(
    { prefix: "codex-tab-defer-gates-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const projections = (
        service as unknown as {
          projections: {
            getSessionStateUpdate(input: unknown, awaitModelCatalog?: boolean): Promise<unknown>;
          };
        }
      ).projections;
      const known = { ...tab, logicalSessionKey: "env-env-1:codex-known-thread" };
      const deferred = async (identity: typeof tab, awaitModelCatalog = false) => {
        reads.mockClear();
        await within(
          projections.getSessionStateUpdate(
            { ...identity, viewVersion: 1, forceSnapshot: true },
            awaitModelCatalog,
          ),
        );
        expect(reads).toHaveBeenCalledTimes(1);
        return reads.mock.calls[0]?.[1]?.deferRuntimeHealth === true;
      };
      const send = async (identity: typeof tab, requestId: string, during: () => Promise<void>) => {
        const dispatch = service.dispatchPrompt({ ...identity, prompt: "go", requestId });
        try {
          await waitForCondition(() => held.length > 0);
          await during();
        } finally {
          for (const release of held.splice(0)) release();
          await dispatch;
        }
      };
      await service.ensureSession({ ...tab, model: "gpt-held" });
      // Nothing in flight: an ordinary read.
      expect(await deferred(tab)).toBe(false);
      await send(tab, "first", async () => {
        expect(await deferred(tab)).toBe(true);
        // A caller that needs the catalogue still gets authoritative health.
        expect(await deferred(tab, true)).toBe(false);
      });
      // Once a send has been acknowledged, later sends do not defer.
      await send(tab, "second", async () => expect(await deferred(tab)).toBe(false));

      // Nor does a session whose thread identity is already known.
      const session = await service.ensureSession({ ...known, model: "gpt-held" });
      await storage.recordNativeAgentSessionResumeIdentity(
        session.key,
        session.providerSessionId,
        "thread-known",
      );
      await send(known, "first", async () => expect(await deferred(known)).toBe(false));
    },
  );
});

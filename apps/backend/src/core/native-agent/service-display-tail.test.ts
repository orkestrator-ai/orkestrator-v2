import { describe, expect, mock, test } from "bun:test";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import { NativeAgentService } from "./service.js";
import {
  createProviderStub,
  waitForCondition,
  withService,
  refusingInvoke,
} from "./service-projection-test-support.js";
import { collaborators } from "./service-test-collaborators.js";
import { providerCacheKey } from "./provider-registry.js";

/**
 * Restart-preview checkpoints through the real projection path (plan step
 * 07): deletion fences a pending checkpoint, and shutdown drains the newest
 * pending preview instead of discarding it.
 */
const liveWindow = { messages: 100, targetBytes: 512 * 1024 } as const;

function transcriptProvider(content: string) {
  return createProviderStub("cursor", {
    transcriptSnapshot: async () => ({
      messages: [
        {
          id: "m1",
          role: "assistant",
          content,
          parts: [],
          createdAt: "2026-09-09T00:00:00.000Z",
        },
      ],
      complete: true,
      revision: 1,
      sourceToken: "source-1",
      freshness: "current" as const,
    }),
  });
}

const identity = {
  environmentId: "env-1",
  agent: "cursor" as const,
  logicalSessionKey: "env-env-1:display-tail",
};
const sessionKey = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);

describe("native agent display-tail checkpoints", () => {
  test("a saved first window and a provider seed never overwrite 100 recovery rows across restarts", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      role: "assistant" as const,
      content: "x".repeat(3600),
      parts: [],
      createdAt: "2026-09-09T00:00:00.000Z",
    }));
    const stub = createProviderStub("cursor", {
      transcriptSnapshot: async () => ({
        messages: rows,
        complete: true,
        revision: 1,
        freshness: "current" as const,
      }),
    });
    const provider = async () => stub.provider;
    await withService({ prefix: "ork-first-restart-", provider }, async ({ service, storage }) => {
      await service.ensureSession(identity);
      const input = { ...identity, viewVersion: 1 as const, liveWindow };
      await service.getTranscriptUpdate(input);
      await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
      const saved = await storage.getNativeAgentDisplayTail(sessionKey);
      expect(saved?.messages).toHaveLength(100);
      const seed = await service.readAgentSeed({ ...identity, firstWindow: true });
      expect(seed?.transcript.value.messages.at(-1)).toMatchObject({ id: "99" });
      expect(seed!.transcript.value.messages.length).toBeLessThan(20);
      await service.shutdown();
      const restarted = new NativeAgentService(storage, refusingInvoke, { provider });
      try {
        const preview = await restarted.getTranscriptUpdate({ ...input, firstWindow: true });
        if (preview.status !== "snapshot") throw new Error(preview.status);
        expect(preview.value.freshness).toBe("cached");
        expect(preview.value.historyComplete).toBe(false);
        expect(preview.value.messages.at(-1)).toMatchObject({ id: "99" });
        expect(preview.value.messages.length).toBeLessThan(20);
        expect(Buffer.byteLength(JSON.stringify(preview))).toBeLessThanOrEqual(65536);
        await collaborators(restarted).projections.flushDisplayTailPersist(sessionKey);
      } finally {
        await restarted.shutdown();
      }
      expect(await storage.getNativeAgentDisplayTail(sessionKey)).toEqual(saved);
      const again = new NativeAgentService(storage, refusingInvoke, { provider });
      try {
        expect(await again.getTranscriptUpdate(input)).toMatchObject({
          status: "snapshot",
          value: { freshness: "cached", messages: saved!.messages },
        });
      } finally {
        await again.shutdown();
      }
    });
  });

  test("widening a saved first window keeps the saved rows while a restarted provider is cold", async () => {
    const rows = Array.from({ length: 100 }, (_, i) => ({
      id: String(i),
      role: "assistant" as const,
      content: `row ${i}`,
      parts: [],
      createdAt: "2026-09-09T00:00:00.000Z",
    }));
    const hydrated = [...rows.slice(1), { ...rows[0]!, id: "100", content: "hydrated" }];
    let cold = false;
    let release: (() => void) | undefined;
    const messages = mock(
      () =>
        new Promise<typeof hydrated>((resolve) => {
          release = () => resolve(hydrated);
        }),
    );
    // A restarted bridge knows the thread but has not loaded its rollout yet:
    // its no-touch preview is empty, cached and explicitly incomplete.
    const transcriptSnapshot = mock(async () =>
      cold
        ? {
            messages: [],
            complete: false,
            sourceToken: "source-cold",
            freshness: "cached" as const,
          }
        : { messages: rows, complete: true, revision: 1, freshness: "current" as const },
    );
    const stub = createProviderStub("cursor", { transcriptSnapshot, messages });
    const provider = async () => stub.provider;
    await withService({ prefix: "ork-first-widen-", provider }, async ({ service, storage }) => {
      await service.ensureSession(identity);
      const input = { ...identity, viewVersion: 1 as const, liveWindow };
      await service.getTranscriptUpdate(input);
      await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
      const saved = await storage.getNativeAgentDisplayTail(sessionKey);
      expect(saved?.messages).toHaveLength(100);
      await service.shutdown();
      cold = true;
      const restarted = new NativeAgentService(storage, refusingInvoke, { provider });
      try {
        const preview = await restarted.getTranscriptUpdate({ ...input, firstWindow: true });
        if (preview.status !== "snapshot") throw new Error(preview.status);
        expect(preview.value.messages.at(-1)).toMatchObject({ id: "99" });
        // The renderer's widening read: forced, after the preview painted.
        for (let poll = 0; poll < 2; poll++) {
          const full = await restarted.getTranscriptUpdate({ ...input, forceSnapshot: true });
          if (full.status !== "snapshot") throw new Error(full.status);
          expect(full.value.messages.map((m) => (m as { id?: string }).id)).toEqual(
            rows.map((m) => m.id),
          );
        }
        await waitForCondition(() => release !== undefined);
        release!();
        await waitForCondition(async () => {
          const next = await restarted.getTranscriptUpdate({ ...input, forceSnapshot: true });
          return (
            next.status === "snapshot" &&
            (next.value.messages.at(-1) as { id?: string } | undefined)?.id === "100"
          );
        });
        await collaborators(restarted).projections.flushDisplayTailPersist(sessionKey);
      } finally {
        await restarted.shutdown();
      }
    });
  });

  test.each([false, true])(
    "a first read cannot checkpoint an empty or oversized answer (empty=%s)",
    async (empty) => {
      const stub = empty
        ? createProviderStub("cursor", {
            transcriptSnapshot: async () => ({
              messages: [],
              complete: true,
              freshness: "current" as const,
            }),
          })
        : transcriptProvider("x".repeat(100000));
      await withService(
        { prefix: "ork-first-budget-", provider: async () => stub.provider },
        async ({ service, storage }) => {
          await service.ensureSession(identity);
          const read = await service.getTranscriptUpdate({
            ...identity,
            viewVersion: 1,
            liveWindow,
            firstWindow: true,
          });
          expect(read.status).toBe(empty ? "snapshot" : "unavailable");
          const seed = await service.readAgentSeed({ ...identity, firstWindow: true });
          if (empty) expect(seed?.transcript.value.messages).toEqual([]);
          else expect(seed).toBeNull();
          await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
          expect(await storage.getNativeAgentDisplayTail(sessionKey)).toBeNull();
        },
      );
    },
  );

  test("a checkpoint pending across session invalidation never resurrects the tail", async () => {
    const stub = transcriptProvider("before invalidation");
    await withService(
      { prefix: "orkestrator-display-tail-fence-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        await service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        const session = await storage.getNativeAgentSession(sessionKey);
        expect(session).not.toBeNull();
        // Invalidation deletes the tail while the 2 s checkpoint is pending.
        expect(
          await storage.invalidateNativeAgentSession(sessionKey, session!.providerSessionId),
        ).toBe(true);
        await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
        expect(await storage.getNativeAgentDisplayTail(sessionKey)).toBeNull();
      },
    );
  });

  test("an environment delete fences a checkpoint captured before it", async () => {
    const stub = transcriptProvider("before delete");
    await withService(
      { prefix: "orkestrator-display-tail-env-fence-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        await service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        const fence = storage.captureNativeAgentDisplayTailFence();
        await storage.deleteNativeAgentSessionsByEnvironment(identity.environmentId);
        await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
        expect(await storage.getNativeAgentDisplayTail(sessionKey)).toBeNull();
        expect(storage.captureNativeAgentDisplayTailFence()).toBeGreaterThan(fence);
      },
    );
  });

  test("shutdown drains the newest pending preview so a restart can paint it", async () => {
    const stub = transcriptProvider("latest streamed text");
    await withService(
      { prefix: "orkestrator-display-tail-shutdown-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        await service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        expect(await storage.getNativeAgentDisplayTail(sessionKey)).toBeNull();
        await service.shutdown();
        const persisted = await storage.getNativeAgentDisplayTail(sessionKey);
        expect(persisted?.messages).toMatchObject([{ id: "m1", content: "latest streamed text" }]);
        expect(persisted?.historyComplete).toBe(true);
      },
    );
  });
});

test("a first open only reads a mapped resident session and never checkpoints its seed", async () => {
  const stub = transcriptProvider("seed");
  let resolutions = 0;
  await withService(
    {
      prefix: "orkestrator-agent-seed-",
      provider: async () => {
        resolutions++;
        return stub.provider;
      },
    },
    async ({ service, storage }) => {
      expect(await service.readAgentSeed(identity)).toBeNull();
      expect(resolutions).toBe(0);
      const session = await service.ensureSession(identity);
      const before = await storage.getNativeAgentSession(sessionKey);
      expect(await service.readAgentSeed({ ...identity, logicalSessionKey: "other" })).toBeNull();
      const seed = await service.readAgentSeed(identity);
      expect(seed?.state.value.identity).toEqual(seed!.transcript.value.identity);
      expect(seed?.state.value.identity).toMatchObject(service.viewGeneration(session));
      expect(seed?.transcript.value.messages).toMatchObject([{ id: "m1" }]);
      expect((await service.readAgentSeed(identity))?.transcript.value.freshness).toBe("cached");
      await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
      expect(await storage.getNativeAgentDisplayTail(sessionKey)).toBeNull();
      expect(await storage.getNativeAgentSession(sessionKey)).toEqual(before);
      expect(stub.createSession).toHaveBeenCalledTimes(1);
      const followUp = await service.getTranscriptUpdate({
        ...identity,
        viewVersion: 1,
        liveWindow,
        knownToken: seed!.transcript.token,
      });
      expect(followUp.status).toBe("unchanged");
      await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
      expect((await storage.getNativeAgentDisplayTail(sessionKey))?.messages).toMatchObject([
        { id: "m1" },
      ]);
    },
  );
});

test("a mapping removed during a seed read cannot supply either view", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stub = createProviderStub("cursor", {
    sessionStateSnapshot: async () => {
      started.resolve();
      await release.promise;
      return { status: "idle" as const };
    },
  });
  await withService(
    { prefix: "orkestrator-seed-replaced-", provider: async () => stub.provider },
    async ({ service, storage }) => {
      const session = await service.ensureSession(identity);
      const pending = service.readAgentSeed(identity);
      try {
        await started.promise;
        expect(
          await storage.invalidateNativeAgentSession(sessionKey, session.providerSessionId),
        ).toBe(true);
      } finally {
        release.resolve();
      }
      expect(await pending).toBeNull();
      expect(await service.readAgentSeed(identity)).toBeNull();
    },
  );
});

/*
 * A bridge replaced or reconnected while the two seed reads run answers from a
 * different provider generation than the one captured before them, so neither
 * view may reach the client; the next open reads the new generation.
 */
for (const change of ["replaced provider", "new bridge generation"] as const) {
  test(`a ${change} during a seed read cannot supply either view`, async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let gate = true;
    const stub = createProviderStub("cursor", {
      sessionStateSnapshot: async () => {
        if (gate) {
          started.resolve();
          await release.promise;
        }
        return { status: "idle" as const };
      },
    });
    await withService(
      { prefix: "orkestrator-seed-generation-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = await service.ensureSession(identity);
        const registry = collaborators(service).providerRegistry;
        const cacheKey = providerCacheKey(identity.environmentId, identity.agent);
        expect(registry.cached(cacheKey)).toBe(stub.provider);
        const before = service.viewGeneration(session).sourceGeneration;
        const pending = service.readAgentSeed(identity);
        try {
          await started.promise;
          if (change === "replaced provider") {
            registry.cache(cacheKey, createProviderStub("cursor").provider);
          } else {
            registry.cache(cacheKey, stub.provider, "bridge-restarted");
            expect(service.viewGeneration(session).sourceGeneration).not.toBe(before);
          }
        } finally {
          gate = false;
          release.resolve();
        }
        expect(await pending).toBeNull();
        const next = await service.readAgentSeed(identity);
        expect(next?.state.value.identity.sourceGeneration).toBe(
          service.viewGeneration(session).sourceGeneration,
        );
        expect(await storage.getNativeAgentSession(sessionKey)).toMatchObject({
          providerSessionId: session.providerSessionId,
        });
      },
    );
  });
}

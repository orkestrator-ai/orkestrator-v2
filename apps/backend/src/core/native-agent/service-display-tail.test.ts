import { describe, expect, test } from "bun:test";
import { recurringWorkDiagnostics } from "../recurring/diagnostics.js";
import { createNativeAgentDisplayTail } from "./display-tails.js";
import { nativeAgentSessionStorageKey } from "./service-shared.js";
import { createProviderStub, withService } from "./service-projection-test-support.js";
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
  test("diagnostics count cold view reads and committed evictions without exposing previews", async () => {
    const stub = transcriptProvider("private preview ✨");
    const gauges = () =>
      recurringWorkDiagnostics().caches.find((entry) => entry.name === "native-projection")!.gauges;
    await withService(
      { prefix: "orkestrator-tail-diagnostics-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        const read = { ...identity, viewVersion: 1 as const, liveWindow };
        expect(gauges()).toMatchObject({
          displayTailsHeld: 0,
          displayTailBytesHeld: 0,
          displayTailEvictions: 0,
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 0,
        });
        // One opening with overlapping requests, followed by a warm read.
        await Promise.all([service.getTranscriptUpdate(read), service.getTranscriptUpdate(read)]);
        await service.getTranscriptUpdate(read);
        await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
        const saved = (await storage.getNativeAgentDisplayTail(sessionKey))!;
        expect(saved.messages).toMatchObject([{ content: "private preview ✨" }]);
        expect(gauges()).toMatchObject({
          displayTailsHeld: 1,
          displayTailBytesHeld: Buffer.byteLength(JSON.stringify(saved)),
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 1,
        });
        const writeOther = async (index: number) => {
          const logicalSessionKey = `other-${index}`;
          const value = createNativeAgentDisplayTail({
            ...saved,
            logicalSessionKey,
            providerSessionId: `provider-${index}`,
            title: "private title",
          })!;
          expect(
            await storage.putNativeAgentDisplayTail(
              nativeAgentSessionStorageKey(
                identity.environmentId,
                identity.agent,
                logicalSessionKey,
              ),
              value,
            ),
          ).toBe(true);
        };
        for (let index = 1; index < 256; index++) await writeOther(index);
        service.forgetEnvironmentProjections(identity.environmentId);
        const seed = await service.readAgentSeed(identity);
        expect(seed?.transcript.value).toMatchObject({
          freshness: "cached",
          messages: [{ content: "private preview ✨" }],
        });
        await writeOther(256);
        expect(await storage.getNativeAgentDisplayTail(sessionKey)).toBeNull();
        const snapshot = gauges();
        expect(snapshot).toMatchObject({
          displayTailsHeld: 256,
          displayTailEvictions: 1,
          displayTailSessionEvictions: 1,
          displayTailByteEvictions: 0,
          displayTailFirstReadHits: 1,
          displayTailFirstReadMisses: 1,
        });
        for (const value of Object.values(snapshot)) expect(Number.isSafeInteger(value)).toBe(true);
        for (const text of [
          "private preview",
          "private title",
          identity.logicalSessionKey,
          saved.providerSessionId,
        ]) {
          expect(JSON.stringify(snapshot)).not.toContain(text);
        }
      },
    );
  });

  test("conditional, forced, observer and tool reads do not count as first opens", async () => {
    const stub = transcriptProvider("reply");
    await withService(
      { prefix: "orkestrator-tail-internal-", provider: async () => stub.provider },
      async ({ service }) => {
        await service.ensureSession(identity);
        for (const flags of [
          { knownToken: "prior" },
          { forceSnapshot: true },
          { freshSource: true },
          { pushObservation: true },
        ]) {
          await service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow, ...flags });
          service.forgetEnvironmentProjections(identity.environmentId);
        }
        await service.readToolOutput({
          ...identity,
          toolUseId: "call",
          messageId: "m1",
          mode: "tail",
          limit: 128,
        });
        expect(collaborators(service).projections.cacheGauges()).toMatchObject({
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 0,
        });
      },
    );
  });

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

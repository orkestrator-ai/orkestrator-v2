import { describe, expect, mock, test } from "bun:test";
import { recurringWorkDiagnostics } from "../recurring/diagnostics.js";
import { createNativeAgentDisplayTail } from "./display-tails.js";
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

  test("a remote shell's input and output reach neither the view, its details nor the saved preview", async () => {
    // As a bridge from before the rule would send it.
    const shell = {
      type: "tool-invocation",
      content: "remote_shell",
      toolName: "mcp__orkestrator__remote_shell",
      toolUseId: "call-1",
      toolState: "success",
      toolArgs: { action: "write", id: "s", input: `marker-typed ${"x".repeat(20_000)}` },
      toolOutput: `marker-printed ${"y".repeat(20_000)}`,
    };
    const stub = createProviderStub("cursor", {
      transcriptSnapshot: async () => ({
        messages: [
          {
            id: "m1",
            role: "assistant" as const,
            content: "",
            parts: [shell, { type: "subagent", content: "child", subagentActions: [shell] }],
            createdAt: "2026-09-09T00:00:00.000Z",
          },
        ],
        complete: true,
        revision: 1,
        freshness: "current" as const,
      }),
    });
    const provider = async () => stub.provider;
    await withService({ prefix: "ork-shell-tail-", provider }, async ({ service, storage }) => {
      await service.ensureSession(identity);
      const input = { ...identity, viewVersion: 1 as const, liveWindow };
      const live = await service.getTranscriptUpdate(input);
      expect(JSON.stringify(live)).toContain("remote_shell");
      const { parts } = collaborators(service).projections as unknown as {
        parts: { forTesting(): { toolDetailCache: Map<string, unknown> } };
      };
      const details = Array.from(parts.forTesting().toolDetailCache.values());
      expect(details.length).toBeGreaterThan(0);
      await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
      const saved = await storage.getNativeAgentDisplayTail(sessionKey);
      expect(JSON.stringify(saved)).toContain("remote_shell");
      await service.shutdown();
      const restarted = new NativeAgentService(storage, refusingInvoke, { provider });
      try {
        const preview = await restarted.getTranscriptUpdate(input);
        expect(preview).toMatchObject({ status: "snapshot", value: { freshness: "cached" } });
        for (const value of [live, details, saved, preview])
          expect(JSON.stringify(value)).not.toContain("marker");
      } finally {
        await restarted.shutdown();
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

  test.each(["stopped", "unreachable"] as const)(
    "a first window shows a conversation held in memory while its agent server is %s",
    async (server) => {
      const rows = Array.from({ length: 100 }, (_, i) => ({
        id: String(i),
        role: "assistant" as const,
        content: `row ${i}`,
        parts: [],
        createdAt: "2026-09-09T00:00:00.000Z",
      }));
      let down = false;
      const transcriptSnapshot = mock(async () => {
        if (down) throw new Error("connect ECONNREFUSED");
        return { messages: rows, complete: true, revision: 1, freshness: "current" as const };
      });
      const stub = createProviderStub("cursor", { transcriptSnapshot });
      const starts = mock(() => {});
      const restarted = Promise.withResolvers<void>();
      await withService(
        {
          prefix: "ork-first-stopped-",
          provider: async () => {
            starts();
            // The server takes as long as it likes to come back up.
            if (down) await restarted.promise;
            return stub.provider;
          },
        },
        async ({ service }) => {
          await service.ensureSession(identity);
          const input = { ...identity, viewVersion: 1 as const, liveWindow };
          await service.getTranscriptUpdate(input);
          expect(starts).toHaveBeenCalledTimes(1);
          const reads = transcriptSnapshot.mock.calls.length;
          down = true;
          if (server === "stopped")
            collaborators(service).providerRegistry.evict(identity, stub.provider);

          const first = await service.getTranscriptUpdate({ ...input, firstWindow: true });
          if (first.status !== "snapshot") throw new Error(first.status);
          expect(first.value).toMatchObject({
            firstWindow: true,
            freshness: "cached",
            historyComplete: false,
            messageWindow: { truncated: true, canLoadEarlier: false },
          });
          expect(first.value.historyCursor).toBeUndefined();
          expect(first.value.messages).toEqual(
            rows.slice(-20).map((row) => expect.objectContaining({ id: row.id })),
          );
          // Showing them neither started the server nor asked it for anything.
          expect(starts).toHaveBeenCalledTimes(1);
          expect(transcriptSnapshot).toHaveBeenCalledTimes(reads);

          // The read that widens the preview reconnects, as it did before.
          const widening = service.getTranscriptUpdate({ ...input, forceSnapshot: true });
          if (server === "stopped") {
            await waitForCondition(() => starts.mock.calls.length === 2);
            down = false;
            restarted.resolve();
            const full = await widening;
            if (full.status !== "snapshot") throw new Error(full.status);
            expect(full.value.messages).toHaveLength(100);
          } else expect((await widening).status).toBe("unavailable");
        },
      );
    },
  );

  test("a forced first window reads the provider, not the conversation held in memory", async () => {
    const row = (id: string) => ({
      id,
      role: "assistant" as const,
      content: `row ${id}`,
      parts: [],
      createdAt: "2026-09-09T00:00:00.000Z",
    });
    let messages = [row("held")];
    const transcriptSnapshot = mock(async () => ({
      messages,
      complete: true,
      revision: messages.length,
      freshness: "current" as const,
    }));
    const stub = createProviderStub("cursor", { transcriptSnapshot });
    await withService(
      { prefix: "ork-first-forced-", provider: async () => stub.provider },
      async ({ service }) => {
        await service.ensureSession(identity);
        const input = { ...identity, viewVersion: 1 as const, liveWindow };
        await service.getTranscriptUpdate(input);
        messages = [...messages, row("new")];
        const reads = transcriptSnapshot.mock.calls.length;
        const firstWindow = async (forceSnapshot: boolean) => {
          const read = await service.getTranscriptUpdate({
            ...input,
            firstWindow: true,
            forceSnapshot,
          });
          if (read.status !== "snapshot") throw new Error(read.status);
          return read.value.messages.map((message) => (message as { id?: string }).id);
        };
        expect(await firstWindow(false)).toEqual(["held"]);
        expect(transcriptSnapshot).toHaveBeenCalledTimes(reads);
        expect(await firstWindow(true)).toEqual(["held", "new"]);
        expect(transcriptSnapshot.mock.calls.length).toBeGreaterThan(reads);
      },
    );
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

  test("diagnostics count cold view reads and committed evictions without exposing previews", async () => {
    const stub = transcriptProvider("private preview ✨");
    const entry = () =>
      recurringWorkDiagnostics().caches.find((cache) => cache.name === "native-projection")!;
    // Levels a soak trends, and run totals kept apart from them.
    const gauges = () => entry().gauges;
    const counters = () => entry().counters ?? {};
    await withService(
      { prefix: "orkestrator-tail-diagnostics-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        await service.ensureSession(identity);
        const read = { ...identity, viewVersion: 1 as const, liveWindow };
        expect(gauges()).toMatchObject({ displayTailsHeld: 0, displayTailBytesHeld: 0 });
        expect(counters()).toMatchObject({
          displayTailEvictions: 0,
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 0,
        });
        for (const field of Object.keys(counters())) expect(gauges()).not.toHaveProperty(field);
        // One opening with overlapping requests, followed by a warm read.
        await Promise.all([service.getTranscriptUpdate(read), service.getTranscriptUpdate(read)]);
        await service.getTranscriptUpdate(read);
        await collaborators(service).projections.flushDisplayTailPersist(sessionKey);
        const saved = (await storage.getNativeAgentDisplayTail(sessionKey))!;
        expect(saved.messages).toMatchObject([{ content: "private preview ✨" }]);
        expect(gauges()).toMatchObject({
          displayTailsHeld: 1,
          displayTailBytesHeld: Buffer.byteLength(JSON.stringify(saved)),
          displayTailFirstReadLookups: 0,
        });
        expect(counters()).toMatchObject({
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
        expect(gauges()).toMatchObject({ displayTailsHeld: 256 });
        const snapshot = { ...gauges(), ...counters() };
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
        expect(collaborators(service).projections.cacheCounters()).toMatchObject({
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 0,
        });
      },
    );
  });

  test("a seed never counts or serves a preview saved for a replaced provider session", async () => {
    const stub = transcriptProvider("current conversation");
    await withService(
      { prefix: "orkestrator-tail-replaced-seed-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = await service.ensureSession(identity);
        // The logical key was resumed onto another conversation: its saved
        // row still belongs to the previous provider session.
        const previous = createNativeAgentDisplayTail({
          environmentId: identity.environmentId,
          agent: identity.agent,
          logicalSessionKey: identity.logicalSessionKey,
          providerSessionId: `${session.providerSessionId}-previous`,
          historyEpoch: "epoch-previous",
          messages: [{ id: "old", role: "assistant", content: "previous conversation", parts: [] }],
          historyComplete: true,
          updatedAt: "2026-09-09T00:00:00.000Z",
        })!;
        expect(await storage.putNativeAgentDisplayTail(sessionKey, previous)).toBe(true);
        const seed = await service.readAgentSeed(identity);
        expect(seed?.transcript.value.messages).toMatchObject([
          { content: "current conversation" },
        ]);
        expect(seed?.transcript.value.identity.providerSessionId).toBe(session.providerSessionId);
        expect(collaborators(service).projections.cacheCounters()).toMatchObject({
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 1,
        });
        // The previous conversation's view was never cached for later readers.
        const later = await service.getTranscriptUpdate({
          ...identity,
          viewVersion: 1,
          liveWindow,
        });
        expect(later.status === "snapshot" && later.value.messages).toMatchObject([
          { content: "current conversation" },
        ]);
      },
    );
  });

  test("a row whose logical key differs counts as a miss", async () => {
    const stub = transcriptProvider("reply");
    await withService(
      { prefix: "orkestrator-tail-logical-mismatch-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const session = await service.ensureSession(identity);
        const foreign = createNativeAgentDisplayTail({
          environmentId: identity.environmentId,
          agent: identity.agent,
          logicalSessionKey: "some-other-tab",
          providerSessionId: session.providerSessionId,
          historyEpoch: "epoch-1",
          messages: [{ id: "x", role: "assistant", content: "foreign preview", parts: [] }],
          historyComplete: true,
          updatedAt: "2026-09-09T00:00:00.000Z",
        })!;
        expect(await storage.putNativeAgentDisplayTail(sessionKey, foreign)).toBe(true);
        const read = await service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow });
        expect(read.status === "snapshot" && read.value.messages).toMatchObject([
          { content: "reply" },
        ]);
        expect(collaborators(service).projections.cacheCounters()).toMatchObject({
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 1,
        });
      },
    );
  });

  test("a pending state read does not hide a later cold view lookup", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let gate = true;
    const stub = createProviderStub("cursor", {
      transcriptSnapshot: transcriptProvider("reply").provider.transcriptSnapshot,
      sessionStateSnapshot: async () => {
        if (gate) {
          started.resolve();
          await release.promise;
        }
        return { status: "idle" as const };
      },
    });
    await withService(
      { prefix: "orkestrator-tail-state-overlap-", provider: async () => stub.provider },
      async ({ service }) => {
        await service.ensureSession(identity);
        const projections = collaborators(service).projections;
        const read = { ...identity, viewVersion: 1 as const, liveWindow };
        const state = service.getSessionStateUpdate({ ...identity, viewVersion: 1 });
        try {
          await started.promise;
          await service.getTranscriptUpdate(read);
          projections.invalidateProjection(sessionKey);
          await service.getTranscriptUpdate(read);
          // Both lookups were separate cold opens of the same session.
          const totals = projections.cacheCounters();
          expect(totals.displayTailFirstReadHits! + totals.displayTailFirstReadMisses!).toBe(2);
          expect(projections.cacheGauges().displayTailFirstReadLookups).toBe(0);
        } finally {
          gate = false;
          release.resolve();
        }
        await state;
        // Overlapping equivalent view requests are still one sample.
        projections.invalidateProjection(sessionKey);
        await Promise.all([service.getTranscriptUpdate(read), service.getTranscriptUpdate(read)]);
        const totals = projections.cacheCounters();
        expect(totals.displayTailFirstReadHits! + totals.displayTailFirstReadMisses!).toBe(3);
      },
    );
  });

  test("a tool read racing a cold view leaves exactly the view's sample", async () => {
    const stub = transcriptProvider("reply");
    await withService(
      { prefix: "orkestrator-tail-tool-overlap-", provider: async () => stub.provider },
      async ({ service }) => {
        await service.ensureSession(identity);
        await Promise.all([
          service.readToolOutput({
            ...identity,
            toolUseId: "call",
            messageId: "m1",
            mode: "tail",
            limit: 128,
          }),
          service.getTranscriptUpdate({ ...identity, viewVersion: 1, liveWindow }),
        ]);
        expect(collaborators(service).projections.cacheCounters()).toMatchObject({
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 1,
        });
      },
    );
  });

  test("each retry after a failed provider read is its own cold lookup", async () => {
    let failures = 1;
    const working = transcriptProvider("reply").provider.transcriptSnapshot!;
    const stub = createProviderStub("cursor", {
      transcriptSnapshot: async (...args) => {
        if (failures-- > 0) throw new Error("provider unavailable");
        return working(...args);
      },
    });
    await withService(
      { prefix: "orkestrator-tail-retry-", provider: async () => stub.provider },
      async ({ service }) => {
        await service.ensureSession(identity);
        const read = { ...identity, viewVersion: 1 as const, liveWindow };
        const failed = await service.getTranscriptUpdate(read).catch(() => null);
        expect(failed?.status === "snapshot").toBe(false);
        const retried = await service.getTranscriptUpdate(read);
        expect(retried.status).toBe("snapshot");
        // Nothing was cached by the failure, so the retry is a second miss.
        expect(collaborators(service).projections.cacheCounters()).toMatchObject({
          displayTailFirstReadHits: 0,
          displayTailFirstReadMisses: 2,
        });
      },
    );
  });

  test("real checkpoints keep accumulating past the scheduler's 128 pending keys", async () => {
    let created = 0;
    const stub = createProviderStub("cursor", {
      createSession: async () => `provider-${created++}`,
      transcriptSnapshot: transcriptProvider("checkpointed").provider.transcriptSnapshot,
    });
    await withService(
      { prefix: "orkestrator-tail-many-checkpoints-", provider: async () => stub.provider },
      async ({ service, storage }) => {
        const projections = collaborators(service).projections;
        const count = 130;
        for (let index = 0; index < count; index++) {
          const session = { ...identity, logicalSessionKey: `env-env-1:many-${index}` };
          await service.ensureSession(session);
          await service.getTranscriptUpdate({ ...session, viewVersion: 1, liveWindow });
          await projections.flushDisplayTailPersist(
            nativeAgentSessionStorageKey(
              session.environmentId,
              session.agent,
              session.logicalSessionKey,
            ),
          );
        }
        expect(projections.cacheGauges()).toMatchObject({
          displayTailsHeld: count,
          displayTailCheckpoints: 0,
        });
        expect(projections.cacheCounters()).toMatchObject({ displayTailEvictions: 0 });
        const oldest = await storage.getNativeAgentDisplayTail(
          nativeAgentSessionStorageKey(identity.environmentId, identity.agent, "env-env-1:many-0"),
        );
        expect(oldest?.messages).toMatchObject([{ content: "checkpointed" }]);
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

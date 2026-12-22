import { describe, expect, mock, spyOn, test } from "bun:test";
import sharp from "sharp";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { nativeAgentSessionResumeIdentity } from "../models.js";
import { NativeAgentCatalogCache } from "./catalog-cache.js";
import {
  addEnvironment,
  createProviderStub,
  createStorage,
} from "./service-projection-test-support.js";
import {
  nativeAgentSessionStorageKey,
  type CommandInvoker,
  type NativeAgentRuntimeProvider,
  type NativeAgentProjectionInput,
  type StorageService,
} from "./service-shared.js";
import {
  NativeAgentTranscriptProjection,
  type NativeAgentTranscriptProjectionHost,
} from "./transcript-projection.js";

import { transcriptMediaPins } from "./transcript-media-pins.js";

const identity = {
  environmentId: "env-1",
  agent: "opencode" as const,
  logicalSessionKey: "env-env-1:tab-direct",
};
const sessionKey = nativeAgentSessionStorageKey(
  identity.environmentId,
  identity.agent,
  identity.logicalSessionKey,
);

function textMessage(id: string, content: string) {
  return {
    id,
    role: "assistant",
    content,
    parts: [{ type: "text", content }],
    createdAt: "2026-10-01T00:00:00.000Z",
  };
}

/**
 * A projection wired directly to real storage and a stub provider, with the
 * service's callbacks replaced by the smallest honest stand-ins.
 */
async function withProjection(
  provider: NativeAgentRuntimeProvider,
  run: (context: {
    projection: NativeAgentTranscriptProjection;
    storage: StorageService;
    host: NativeAgentTranscriptProjectionHost;
  }) => Promise<void>,
  projectionIdentity: NativeAgentProjectionInput = identity,
  options: NativeAgentTranscriptProjectionHost["options"] = {},
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-transcript-projection-"));
  const storage = await createStorage(dataDir);
  await addEnvironment(storage);
  const projectionSessionKey = nativeAgentSessionStorageKey(
    projectionIdentity.environmentId,
    projectionIdentity.agent,
    projectionIdentity.logicalSessionKey,
  );
  await storage.getOrCreateNativeAgentSession(
    {
      key: projectionSessionKey,
      ...projectionIdentity,
    },
    async () => "provider-session",
  );
  const catalogs = new NativeAgentCatalogCache({
    invoke: (async () => []) as CommandInvoker,
    now: () => Date.now(),
    announce: () => undefined,
  });
  const host: NativeAgentTranscriptProjectionHost = {
    storage,
    options,
    catalogs,
    observedActivity: () => undefined,
    hasPendingSessionMutation: () => false,
    providerGeneration: () => "generation-1",
    now: () => Date.now(),
    isStopped: () => false,
    assertProjectionInput: () => undefined,
    resolveProjectionSession: async (input) => {
      const key = nativeAgentSessionStorageKey(
        input.environmentId,
        input.agent,
        input.logicalSessionKey,
      );
      const session = await storage.getNativeAgentSession(key);
      return session ? { key, session, provider, transient: false } : null;
    },
    provider: async () => provider,
    recordAsyncQuestionAttention: mock(async () => undefined),
    scheduleAmbiguousDispatchSettle: mock(() => undefined),
    scheduleAmbiguousSteerSettle: mock(() => undefined),
    watchWaitingSteers: mock(() => undefined),
  };
  const projection = new NativeAgentTranscriptProjection(host);
  try {
    await run({ projection, storage, host });
  } finally {
    await Promise.allSettled(projection.pendingRefreshes());
    await projection.settleAndClearProgressiveReads();
    projection.clear();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("NativeAgentTranscriptProjection", () => {
  test.each([undefined, "detail-recovery"] as const)(
    "a late generated title cannot change a replacement conversation's cached title or revision (%s)",
    async (representation) => {
      const readIdentity = { ...identity, ...(representation ? { representation } : {}) };
      let resolveTitle!: (value: { title: string; strategy: "codex" }) => void;
      const generated = new Promise<{ title: string; strategy: "codex" }>((resolve) => {
        resolveTitle = resolve;
      });
      const generate = mock(() => generated);
      const stub = createProviderStub("opencode", {
        interactiveSnapshot: async (sessionId) => ({
          status: "idle",
          ...(sessionId === "replacement-session" ? { title: "Replacement title" } : {}),
          messages: [{ ...textMessage("u1", "Original request"), role: "user" }],
        }),
      });
      await withProjection(
        stub.provider,
        async ({ projection, storage }) => {
          try {
            await projection.refreshProjection(readIdentity, true);
            expect(generate).toHaveBeenCalledTimes(1);
            await storage.adoptNativeAgentSession({
              key: sessionKey,
              ...identity,
              providerSessionId: "replacement-session",
              expectedProviderSessionId: "provider-session",
            });
            const replacement = await projection.refreshProjection(readIdentity, true);
            expect(replacement?.sessionId).toBe("replacement-session");
            const revision = replacement?.revision;
            const title = replacement?.title;
            resolveTitle({ title: "Stale generated title", strategy: "codex" });
            await Promise.allSettled(projection.pendingRefreshes());
            const cached = projection.cachedProjectionSnapshot(
              identity.environmentId,
              identity.agent,
              identity.logicalSessionKey,
            );
            expect(cached?.sessionId).toBe("replacement-session");
            expect(cached?.title).toBe(title);
            expect(cached?.revision).toBe(revision);
          } finally {
            resolveTitle({ title: "Stale generated title", strategy: "codex" });
          }
        },
        identity,
        { sessionTitles: { generate, shutdown: async () => {} } },
      );
    },
  );

  test("defers a replayed Claude user image and resolves its original bytes", async () => {
    const claudeIdentity = { ...identity, agent: "claude" as const };
    const png = await sharp({
      create: { width: 48, height: 32, channels: 3, background: "blue" },
    })
      .png()
      .toBuffer();
    const fileUrl = `data:image/png;base64,${png.toString("base64")}`;
    const image = {
      type: "image",
      content: "image-1.png",
      fileUrl,
      imageSource: "attachment",
    };
    const stub = createProviderStub("claude", {
      messages: async () => [
        {
          id: "claude-user-image",
          role: "user",
          content: "",
          parts: [image],
          createdAt: "2026-10-01T00:00:00.000Z",
        },
      ],
    });
    await withProjection(
      stub.provider,
      async ({ projection }) => {
        const projected = await projection.refreshProjection(claudeIdentity, true);
        const messages = projected?.messages as Array<{
          id: string;
          role: string;
          parts: Array<Record<string, unknown>>;
        }>;
        expect(messages).toHaveLength(1);
        expect(messages[0]).toMatchObject({ id: "claude-user-image", role: "user" });
        expect(messages[0]?.parts).toEqual([
          {
            type: "image",
            content: "image-1.png",
            imageSource: "attachment",
            detailRef: expect.any(String),
          },
        ]);
        expect(JSON.stringify(projected)).not.toContain(fileUrl);
        const detailRef = messages[0]!.parts[0]!.detailRef as string;
        const thumbnail = await projection.getProjectionToolDetails({
          ...claudeIdentity,
          detailRef,
          thumbnail: true,
        });
        expect(thumbnail.thumbnail).toBe(true);
        expect(
          await sharp(Buffer.from(thumbnail.fileDataUrl!.split(",")[1]!, "base64")).metadata(),
        ).toMatchObject({ format: "webp", width: 48, height: 32 });
        expect(await projection.getProjectionToolDetails({ ...claudeIdentity, detailRef })).toEqual(
          {
            detailRef,
            fileDataUrl: fileUrl,
          },
        );
        expect(image.fileUrl).toBe(fileUrl);
      },
      claudeIdentity,
    );
  });

  test.each(["before-read", "after-read", "quota", "missing"] as const)(
    "deferred local images stay readable and live without caching (%s)",
    async (mode) => {
      const parts: unknown[] = [];
      const stub = createProviderStub("opencode", {
        messages: async () => [{ ...textMessage("image", ""), parts }],
      });
      await withProjection(stub.provider, async ({ projection, storage }) => {
        const imagePath = path.join(storage.getDataDir(), "shot.png");
        await fs.writeFile(imagePath, "first");
        parts.push({ type: "image", content: imagePath });
        const projected = await projection.refreshProjection(identity, true);
        const detailRef = (projected!.messages[0] as { parts: Array<{ detailRef: string }> })
          .parts[0]!.detailRef;
        const store = transcriptMediaPins(storage.getDataDir());
        const pin = spyOn(store, "pin").mockImplementation(async (_identity, read) => {
          if (mode === "before-read") throw new Error("usage scan failed");
          const current = await read();
          if (mode === "after-read") {
            // A second read would fail: return the bytes already read successfully.
            await fs.rm(imagePath);
            throw new Error("pin write failed");
          }
          return {
            ...current,
            status: "live",
            reason: mode,
            sha256: "0".repeat(64),
            capturedAt: "2026-10-29T10:00:00Z",
          };
        });
        try {
          for (const contents of ["first", "second"]) {
            await fs.writeFile(imagePath, contents);
            const details = await projection.getProjectionToolDetails({ ...identity, detailRef });
            expect(details.fileDataUrl).toBe(
              `data:image/png;base64,${Buffer.from(contents).toString("base64")}`,
            );
            expect(details.fileSnapshot).toMatchObject({
              status: "live",
              reason: mode === "quota" ? "quota" : "missing",
            });
          }
          expect(pin).toHaveBeenCalledTimes(2);
          await fs.rm(imagePath, { force: true });
          await expect(
            projection.getProjectionToolDetails({ ...identity, detailRef }),
          ).rejects.toThrow();
        } finally {
          pin.mockRestore();
        }
      });
    },
  );

  const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"/>';
  test.each([
    ["an extensionless SVG", `data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`],
    ["a percent-encoded SVG", `data:image/svg+xml,${encodeURIComponent(SVG)}`],
    [
      "SVG bytes behind a raster type",
      `data:image/png;base64,${Buffer.from(SVG).toString("base64")}`,
    ],
  ])(
    "a deferred browser-only image (%s) returns its unmarked original to a tile request",
    async (_label, fileUrl) => {
      const claudeIdentity = { ...identity, agent: "claude" as const };
      const stub = createProviderStub("claude", {
        messages: async () => [
          {
            id: "claude-user-svg",
            role: "user",
            content: "",
            parts: [{ type: "image", content: "Image", fileUrl, imageSource: "attachment" }],
            createdAt: "2026-10-01T00:00:00.000Z",
          },
        ],
      });
      await withProjection(
        stub.provider,
        async ({ projection }) => {
          const projected = await projection.refreshProjection(claudeIdentity, true);
          const part = (projected!.messages[0] as { parts: Array<Record<string, unknown>> })
            .parts[0]!;
          const detailRef = part.detailRef as string;
          expect(typeof detailRef).toBe("string");
          const tile = await projection.getProjectionToolDetails({
            ...claudeIdentity,
            detailRef,
            thumbnail: true,
          });
          expect(tile).toEqual({ detailRef, fileDataUrl: fileUrl });
        },
        claudeIdentity,
      );
    },
  );

  test("a deferred local vector file is returned as its pinned original to a tile request", async () => {
    const parts: unknown[] = [];
    const stub = createProviderStub("opencode", {
      messages: async () => [{ ...textMessage("image", ""), parts }],
    });
    await withProjection(stub.provider, async ({ projection, storage }) => {
      const imagePath = path.join(storage.getDataDir(), "icon.svg");
      await fs.writeFile(imagePath, SVG);
      parts.push({ type: "image", content: imagePath });
      const projected = await projection.refreshProjection(identity, true);
      const detailRef = (projected!.messages[0] as { parts: Array<{ detailRef: string }> })
        .parts[0]!.detailRef;
      const tile = await projection.getProjectionToolDetails({
        ...identity,
        detailRef,
        thumbnail: true,
      });
      expect(tile.thumbnail).toBeUndefined();
      expect(tile.fileDataUrl).toBe(
        `data:image/svg+xml;base64,${Buffer.from(SVG).toString("base64")}`,
      );
      expect(tile.fileSnapshot?.status).toBe("pinned");
    });
  });

  test("a native image detail returns a thumbnail without replacing the original", async () => {
    const parts: unknown[] = [];
    const stub = createProviderStub("opencode", {
      messages: async () => [{ ...textMessage("image", ""), parts }],
    });
    await withProjection(stub.provider, async ({ projection, storage }) => {
      const imagePath = path.join(storage.getDataDir(), "shot.png");
      const bytes = await sharp({
        create: { width: 1024, height: 256, channels: 3, background: "blue" },
      })
        .png()
        .toBuffer();
      await fs.writeFile(imagePath, bytes);
      parts.push({ type: "image", content: imagePath });
      const projected = await projection.refreshProjection(identity, true);
      const detailRef = (projected!.messages[0] as { parts: Array<{ detailRef: string }> })
        .parts[0]!.detailRef;
      const tile = await projection.getProjectionToolDetails({
        ...identity,
        detailRef,
        thumbnail: true,
      });
      expect(tile.thumbnail).toBe(true);
      expect(tile.fileDataUrl).toStartWith("data:image/webp;base64,");
      await fs.rm(imagePath);
      const original = await projection.getProjectionToolDetails({ ...identity, detailRef });
      expect(original.thumbnail).toBeUndefined();
      expect(original.fileSnapshot).toEqual(tile.fileSnapshot);
      expect(original.fileDataUrl).toBe(`data:image/png;base64,${bytes.toString("base64")}`);
    });
  });

  test("deferred local images keep their pinned bytes and report a missing saved copy", async () => {
    const parts: unknown[] = [];
    const stub = createProviderStub("opencode", {
      messages: async () => [{ ...textMessage("image", ""), parts }],
    });
    await withProjection(stub.provider, async ({ projection, storage }) => {
      const imagePath = path.join(storage.getDataDir(), "shot.png");
      await fs.writeFile(imagePath, "first");
      parts.push({ type: "image", content: imagePath });
      const projected = await projection.refreshProjection(identity, true);
      const detailRef = (projected!.messages[0] as { parts: Array<{ detailRef: string }> })
        .parts[0]!.detailRef;
      const read = () => projection.getProjectionToolDetails({ ...identity, detailRef });
      expect((await read()).fileSnapshot?.status).toBe("pinned");
      await fs.writeFile(imagePath, "second");
      expect((await read()).fileDataUrl).toBe(
        `data:image/png;base64,${Buffer.from("first").toString("base64")}`,
      );
      const root = path.join(storage.getDataDir(), "transcript-media-pins");
      const [environment] = await fs.readdir(root);
      await fs.rm(path.join(root, environment!, "blobs"), { recursive: true });
      const live = await read();
      expect(live.fileDataUrl).toBe(
        `data:image/png;base64,${Buffer.from("second").toString("base64")}`,
      );
      expect(live.fileSnapshot).toMatchObject({ status: "live", reason: "missing" });
    });
  });

  test("a refresh projects the provider transcript and caches it for in-memory readers", async () => {
    const stub = createProviderStub("opencode", {
      messages: async () => [textMessage("m1", "hello")],
    });
    await withProjection(stub.provider, async ({ projection }) => {
      expect(
        projection.cachedProjectionSnapshot(
          identity.environmentId,
          identity.agent,
          identity.logicalSessionKey,
        ),
      ).toBeNull();

      const projected = await projection.refreshProjection(identity, true);
      expect(projected?.messages.map((message) => (message as { id: string }).id)).toEqual(["m1"]);
      expect(
        projection.cachedProjectionSnapshot(
          identity.environmentId,
          identity.agent,
          identity.logicalSessionKey,
        ),
      ).toBe(projected);
    });
  });

  test.each([undefined, "thread-kept"])(
    "a missing snapshot cannot create or overwrite the stored identity (%s)",
    async (stored) => {
      const stub = createProviderStub("opencode", {
        interactiveSnapshot: async () => ({
          status: "missing",
          messages: [],
          resumableSessionId: "thread-unverified",
        }),
        sessionStateSnapshot: async () => ({
          status: "missing",
          resumableSessionId: "thread-unverified",
        }),
      });
      await withProjection(stub.provider, async ({ projection, storage }) => {
        if (stored)
          await storage.recordNativeAgentSessionResumeIdentity(
            sessionKey,
            "provider-session",
            stored,
          );
        const before = await storage.getNativeAgentSession(sessionKey);
        await projection.refreshProjection(identity, true);
        await projection.getSessionStateUpdate({ ...identity, viewVersion: 1 });
        const after = await storage.getNativeAgentSession(sessionKey);
        expect(after && nativeAgentSessionResumeIdentity(after)).toBe(stored);
        expect(after).toEqual(before);
      });
    },
  );

  test("an unknown session projects to null", async () => {
    const stub = createProviderStub("opencode");
    await withProjection(stub.provider, async ({ projection }) => {
      await expect(
        projection.refreshProjection({ ...identity, logicalSessionKey: "missing" }, true),
      ).resolves.toBeNull();
    });
  });

  test("invalidation drops the cached view and bumps the session epoch", async () => {
    const stub = createProviderStub("opencode", {
      messages: async () => [textMessage("m1", "hello")],
    });
    await withProjection(stub.provider, async ({ projection }) => {
      await projection.refreshProjection(identity, true);
      const state = projection.forTesting();
      const before = state.projectionEpochs.get(sessionKey) ?? 0;

      projection.invalidateProjection(sessionKey);

      expect(
        projection.cachedProjectionSnapshot(
          identity.environmentId,
          identity.agent,
          identity.logicalSessionKey,
        ),
      ).toBeNull();
      expect(state.projectionEpochs.get(sessionKey) ?? 0).toBeGreaterThan(before);
    });
  });

  test("a recorded stop notice appears once, on the next authoritative projection", async () => {
    const stub = createProviderStub("opencode", {
      messages: async () => [textMessage("m1", "hello")],
    });
    await withProjection(stub.provider, async ({ projection }) => {
      projection.recordStopNotice(sessionKey, "The turn stopped after a graceful interrupt.");
      const contents = (value: { messages: unknown[] } | null) =>
        (value?.messages ?? []).map((message) => (message as { content?: unknown }).content);

      expect(contents(await projection.refreshProjection(identity, true))).toContain(
        "The turn stopped after a graceful interrupt.",
      );
      projection.invalidateProjection(sessionKey);
      expect(contents(await projection.refreshProjection(identity, true))).not.toContain(
        "The turn stopped after a graceful interrupt.",
      );
    });
  });

  test("stop notices stay bounded at 256 sessions", async () => {
    const stub = createProviderStub("opencode");
    await withProjection(stub.provider, async ({ projection }) => {
      for (let index = 0; index < 300; index += 1) {
        projection.recordStopNotice(`session-${index}`, "stopped");
      }
      const { stopNotices } = projection.forTesting();
      expect(stopNotices.size).toBe(256);
      expect(stopNotices.has("session-0")).toBe(false);
      expect(stopNotices.has("session-299")).toBe(true);
    });
  });

  test("clear drops every legacy cache", async () => {
    const stub = createProviderStub("opencode", {
      messages: async () => [textMessage("m1", "hello")],
    });
    await withProjection(stub.provider, async ({ projection }) => {
      await projection.refreshProjection(identity, true);
      await Promise.allSettled(projection.pendingRefreshes());
      projection.clear();
      const state = projection.forTesting();
      expect(state.projectionCache.size).toBe(0);
      expect(state.projectionEpochs.size).toBe(0);
      expect(state.toolDetailCacheBytes()).toBe(0);
      expect(
        projection.cachedProjectionSnapshot(
          identity.environmentId,
          identity.agent,
          identity.logicalSessionKey,
        ),
      ).toBeNull();
    });
  });
});

/** Every gauge key the projection reported before it was split by read model. */
const GAUGE_KEYS = [
  "artifactOverlays",
  "deferredDiscoveryRenewals",
  "directHistoryCursorHandleBytes",
  "directHistoryCursorHandles",
  "directHistoryPageBytes",
  "directHistoryPages",
  "directHistoryReads",
  "directHistorySessions",
  "displayTailBytesHeld",
  "displayTailCheckpoints",
  "displayTailFirstReadLookups",
  "displayTailsHeld",
  "interactiveSnapshotShares",
  "observedSessions",
  "observedSettled",
  "pinnedToolDetails",
  "progressiveDirtyFollowUps",
  "progressiveDiscovery",
  "progressiveDiscoveryBytes",
  "progressiveDiscoveryProviders",
  "progressiveHydrationReadStarts",
  "progressiveHydrationTimers",
  "progressiveHydrations",
  "progressivePreviewFills",
  "progressiveReadEpochs",
  "progressiveReadWaiters",
  "progressiveReads",
  "progressiveSourceTokens",
  "progressiveStates",
  "progressiveTrailing",
  "progressiveTranscriptBytes",
  "progressiveTranscripts",
  "projectedMessageBytes",
  "projectedMessageSessions",
  "projectedMessages",
  "projectionEpochs",
  "projectionMissingSince",
  "projectionRefreshDescriptors",
  "projectionRefreshes",
  "projectionRevisions",
  "projections",
  "remoteToolDetailReads",
  "stopNotices",
  "toolDetailBytes",
  "toolDetailEncodingBytes",
  "toolDetailEncodings",
  "toolDetails",
  "transcriptDeltaBaseBytes",
  "transcriptDeltaBases",
];

describe("the owner's session lifecycle across read models", () => {
  const liveWindow = { messages: 100, targetBytes: 512 * 1024 } as const;
  const progressive = { ...identity, viewVersion: 1 as const };

  /** Fill the full projection, the transcript and state views, and the shared row cache. */
  async function readEveryView(projection: NativeAgentTranscriptProjection): Promise<void> {
    await projection.refreshProjection(identity, true);
    const transcript = await projection.getTranscriptUpdate({ ...progressive, liveWindow });
    expect(transcript.status).toBe("snapshot");
    const state = await projection.getSessionStateUpdate(progressive);
    expect(state.status).toBe("snapshot");
  }

  const toolRow = {
    ...textMessage("m1", "hello"),
    parts: [
      { type: "text", content: "hello" },
      {
        type: "tool-invocation",
        toolName: "bash",
        toolState: "success",
        toolArgs: { command: "echo hello" },
        toolOutput: `output ${"x".repeat(300)}`,
      },
    ],
  };

  test("cache gauges still list every map of every read model", async () => {
    const stub = createProviderStub("opencode");
    await withProjection(stub.provider, async ({ projection }) => {
      expect(Object.keys(projection.cacheGauges()).sort()).toEqual(GAUGE_KEYS);
      // Run totals only rise, so they are counters, never trended gauges.
      expect(Object.keys(projection.cacheCounters()).sort()).toEqual([
        "displayTailByteEvictions",
        "displayTailEvictions",
        "displayTailFirstReadHits",
        "displayTailFirstReadMisses",
        "displayTailOccupancySampleFailures",
        "displayTailSessionEvictions",
      ]);
    });
  });

  test("invalidation bumps both epochs and empties every read model's entries", async () => {
    const stub = createProviderStub("opencode", { messages: async () => [toolRow] });
    await withProjection(stub.provider, async ({ projection }) => {
      await readEveryView(projection);
      const held = projection.cacheGauges();
      expect(held.projections).toBe(1);
      expect(held.progressiveTranscripts).toBe(1);
      expect(held.progressiveStates).toBe(1);
      expect(held.projectedMessages).toBeGreaterThan(0);
      const { projectionEpochs } = projection.forTesting();
      const recovery = `${sessionKey}\0detail-recovery`;
      const before = projectionEpochs.get(sessionKey) ?? 0;
      const recoveryBefore = projectionEpochs.get(recovery) ?? 0;

      projection.invalidateProjection(sessionKey);

      const gauges = projection.cacheGauges();
      expect(gauges.projections).toBe(0);
      expect(gauges.progressiveTranscripts).toBe(0);
      expect(gauges.progressiveTranscriptBytes).toBe(0);
      expect(gauges.progressiveStates).toBe(0);
      expect(gauges.projectedMessages).toBe(0);
      expect(projectionEpochs.get(sessionKey)).toBe(before + 1);
      expect(projectionEpochs.get(recovery)).toBe(recoveryBefore + 1);
    });
  });

  test("an epoch nothing caches or reads is pruned; a cached one is kept", async () => {
    const stub = createProviderStub("opencode", { messages: async () => [toolRow] });
    await withProjection(stub.provider, async ({ projection }) => {
      await projection.refreshProjection(identity, true);
      const state = projection.forTesting();
      state.projectionEpochs.set(sessionKey, 3);
      state.pruneProjectionEpoch(sessionKey);
      expect(state.projectionEpochs.get(sessionKey)).toBe(3);

      projection.invalidateProjection(sessionKey);
      state.pruneProjectionEpoch(sessionKey);
      expect(state.projectionEpochs.has(sessionKey)).toBe(false);
    });
  });

  test("forgetting an environment releases its session from every read model", async () => {
    const stub = createProviderStub("opencode", { messages: async () => [toolRow] });
    await withProjection(stub.provider, async ({ projection }) => {
      await readEveryView(projection);
      expect(projection.forgetEnvironment("env-other")).toBe(0);
      expect(projection.cacheGauges().projections).toBe(1);

      expect(projection.forgetEnvironment(identity.environmentId)).toBe(1);

      const gauges = projection.cacheGauges();
      expect(gauges.projections).toBe(0);
      expect(gauges.projectionRevisions).toBe(0);
      expect(gauges.projectionEpochs).toBe(0);
      expect(gauges.progressiveTranscripts).toBe(0);
      expect(gauges.progressiveStates).toBe(0);
      expect(gauges.projectedMessages).toBe(0);
    });
  });

  test("shutdown settles the progressive reads and clears their caches", async () => {
    const stub = createProviderStub("opencode", { messages: async () => [toolRow] });
    await withProjection(stub.provider, async ({ projection }) => {
      await readEveryView(projection);
      await projection.settleAndClearProgressiveReads();
      const gauges = projection.cacheGauges();
      expect(gauges.progressiveTranscripts).toBe(0);
      expect(gauges.progressiveStates).toBe(0);
      expect(gauges.progressiveReads).toBe(0);
      expect(gauges.projectedMessages).toBe(0);
      // The full projection keeps its view until `clear`.
      expect(gauges.projections).toBe(1);
      projection.clear();
      expect(projection.cacheGauges().projections).toBe(0);
    });
  });
});

describe("permission rules on projection reads", () => {
  test.each(["covered", "unmatched", "transient", "failure"] as const)(
    "%s pending interaction read",
    async (scenario) => {
      const { INTERACTIVE_AGENT_INTERACTION_POLICY, AGENT_INTERACTION_CONTRACT_VERSION: version } =
        await import("@orkestrator/protocol/agent-interactions");
      const { PermissionRuleEnforcer } = await import("../permission-rules/enforcer.js");
      const request = {
        version,
        id: "permission-read",
        provider: "opencode" as const,
        kind: "command-approval" as const,
        origin: "interactive-native" as const,
        sessionId: "provider-session",
        state: "pending" as const,
        revision: 1,
        createdAt: 1,
        updatedAt: 1,
        presentation: { title: "Run", questions: [] },
      };
      let pending = [request];
      const resolve = mock(async () => {
        pending = [];
        return {
          result: "applied" as const,
          interactionId: request.id,
          sessionId: request.sessionId,
          revision: 2,
        };
      });
      const stub = createProviderStub("opencode", {
        interactiveSnapshot: async () => ({ status: "idle", messages: [] }),
        interactions: {
          listPendingInteractions: async () => ({ version, revision: 1, requests: pending }),
          resolveInteraction: resolve,
          permissionRuleDetail: () => ({
            subject: {
              kind: "command",
              command: scenario === "unmatched" ? "npm publish" : "npm test",
            },
            allowOnceAnswers: [],
          }),
        },
      });
      await withProjection(stub.provider, async ({ projection, storage, host }) => {
        const originalResolve = host.resolveProjectionSession;
        host.resolveProjectionSession = async (input) => {
          const resolved = await originalResolve(input);
          return resolved
            ? {
                ...resolved,
                transient: false,
                session: {
                  ...resolved.session,
                  origin: "interactive-native",
                  interactionPolicy: INTERACTIVE_AGENT_INTERACTION_POLICY,
                  policy: {
                    id: "interactive-host",
                    sandbox: "none",
                    approvals: "ask",
                    projectResources: true,
                    networkAccess: "full",
                  },
                },
              }
            : null;
        };
        host.permissionRules = new PermissionRuleEnforcer({
          store: () => storage.permissionRuleStore(),
          getEnvironment: (id) => storage.getEnvironment(id),
          now: () => 10_000,
        });
        const environment = await storage.getEnvironment(identity.environmentId);
        storage.permissionRuleStore().create({
          id: "projection-rule",
          provider: "opencode",
          scope: "project",
          projectId: environment!.projectId,
          kind: "command-prefix",
          pattern: "npm test",
          createdAt: 1,
          createdFrom: {
            environmentId: identity.environmentId,
            agent: "opencode",
            interactionId: "origin",
          },
          useCount: 0,
        });
        const originalApply = host.permissionRules.apply.bind(host.permissionRules);
        const apply = mock(
          scenario === "failure"
            ? async () => {
                throw new Error("unavailable");
              }
            : originalApply,
        );
        host.permissionRules.apply = apply;
        const resolved = await host.resolveProjectionSession(identity);
        const result = await projection.refreshProjection(
          identity,
          true,
          scenario === "transient" && resolved ? { ...resolved, transient: true } : undefined,
        );
        expect(result?.interactions).toHaveLength(scenario === "covered" ? 0 : 1);
        expect(resolve).toHaveBeenCalledTimes(scenario === "covered" ? 1 : 0);
        if (scenario === "transient") expect(apply).not.toHaveBeenCalled();
        if (scenario === "failure" || scenario === "transient")
          expect(result?.interactions?.[0]).toEqual(request);
        if (scenario === "unmatched")
          expect(result?.interactions?.[0]?.presentation.ruleOffer?.patterns).toEqual([
            "npm publish",
          ]);
        expect(storage.permissionRuleStore().listApplications()).toHaveLength(
          scenario === "covered" ? 1 : 0,
        );
      });
    },
  );
});

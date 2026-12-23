/**
 * Plan item 2005, finding T-9: a moving pipeline session refreshes its
 * transcript from a bounded raw window at each persist boundary, not a whole
 * `/messages` read, and the copy it commits always equals the provider's.
 * Every condition that could make the splice differ falls back to the whole
 * read.
 */
import { describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import { bridgeTranscriptSummaryUpdate } from "@orkestrator/protocol/node/bridge-transcript-summary";
import { boundTranscriptResponse } from "@orkestrator/protocol/node/transcript-window";
import { bridgeTranscriptUpdate } from "@orkestrator/protocol/node/progressive-transcript";
import { codexConnection, httpProvider } from "../agent-provider-test-support.js";
import { StorageService } from "../storage/service.js";
import {
  refreshMovedPipelineTranscript,
  spliceTranscriptWindow,
  type TranscriptSummaryState,
} from "./transcript-bounded-refresh.js";
import { BuildPipelineTranscriptCheckpoints } from "./transcript-checkpoints.js";
import { validatesBeforeReview } from "./test-order-test-support.js";

interface Row {
  id: string;
  role: "assistant";
  content: string;
  parts: unknown[];
  createdAt: string;
}

const row = (id: string, content = `row ${id}`): Row => ({
  id,
  role: "assistant",
  content,
  parts: [],
  createdAt: "2026-12-06T00:00:00Z",
});

/** A bridge's transcript routes over one mutable history, with revision notes. */
function fakeBridge(initialRows: number) {
  const bridge = {
    rows: Array.from({ length: initialRows }, (_, index) => row(`row-${index}`)),
    revision: 1,
    contentEpoch: 1,
    revisedIds: [] as string[],
    overflowVersion: 0,
    /** Rows `/messages` drops from the head (its own byte bound). */
    messagesHeadTrim: 0,
    wholeReads: 0,
    windowReads: 0,
    beforeWindow: undefined as (() => void) | undefined,
  };
  const { provider } = httpProvider((url) => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/messages")) {
      bridge.wholeReads += 1;
      return Response.json(
        boundTranscriptResponse(bridge.rows.slice(bridge.messagesHeadTrim), 16 * 1024 * 1024),
      );
    }
    if (parsed.pathname.endsWith("/transcript")) {
      const options = {
        sessionIdentity: "build",
        generation: "g",
        contentEpoch: bridge.contentEpoch,
        revision: bridge.revision,
        complete: true,
        limit: Number(parsed.searchParams.get("limit")),
        targetBytes: Number(parsed.searchParams.get("targetBytes")),
        knownToken: parsed.searchParams.get("knownToken") ?? undefined,
      };
      if (parsed.searchParams.get("version") === "2") {
        return Response.json(
          bridgeTranscriptSummaryUpdate(bridge.rows, {
            ...options,
            pages: true,
            revisedMessageIds: [...bridge.revisedIds].reverse(),
            revisedRowsOverflowVersion: bridge.overflowVersion,
          }),
        );
      }
      bridge.windowReads += 1;
      bridge.beforeWindow?.();
      return Response.json(
        bridgeTranscriptUpdate(bridge.rows, { ...options, revision: bridge.revision }),
      );
    }
    return new Response("", { status: 404 });
  }, codexConnection);
  return {
    bridge,
    provider,
    /** The newest row streams more text, then a new row starts. */
    move(index: number) {
      const last = bridge.rows.at(-1)!;
      bridge.rows[bridge.rows.length - 1] = { ...last, content: `${last.content} done` };
      bridge.rows.push(row(`moved-${index}`, "streaming"));
      bridge.revision += 1;
    },
    /** A late result lands on an older row, noted as a bridge does. */
    revise(id: string) {
      const index = bridge.rows.findIndex((candidate) => candidate.id === id);
      bridge.rows[index] = { ...bridge.rows[index]!, content: "late tool result" };
      bridge.revisedIds.push(id);
      bridge.revision += 1;
    },
  };
}

async function withCheckpoints(
  run: (context: {
    pass: (
      provider: Parameters<typeof refreshMovedPipelineTranscript>[0]["provider"],
    ) => Promise<boolean>;
    committed: () => Promise<unknown[]>;
    checkpoints: BuildPipelineTranscriptCheckpoints;
  }) => Promise<void>,
): Promise<void> {
  const dataDir = await fs.mkdtemp(path.join(tmpdir(), "orkestrator-bounded-refresh-"));
  const storage = validatesBeforeReview(new StorageService(dataDir));
  await storage.init();
  const checkpoints = new BuildPipelineTranscriptCheckpoints(storage);
  const session: PipelineSession = {
    phase: "build",
    iteration: 0,
    sessionKey: "build-0",
    sdkSessionId: "provider-session",
    status: "running",
    startedAt: "2026-12-06T00:00:00.000Z",
    label: "build session",
    messageRevision: 0,
  };
  const pipeline = {
    id: "pipeline-1",
    phase: "building",
    sessions: [session],
    currentSessionIndex: 0,
  } as unknown as BuildPipeline;
  let revision: number | undefined;
  try {
    await run({
      checkpoints,
      // One persist boundary: refresh, then save when it changed.
      pass: async (provider) => {
        const changed = await refreshMovedPipelineTranscript({ checkpoints, session, provider });
        if (!changed) return false;
        const checkpoint = await checkpoints.prepare(pipeline);
        const saved = await storage.saveBuildPipeline(
          "pipeline-1",
          "project-1",
          "",
          2,
          pipeline,
          revision,
        );
        checkpoint.settle();
        revision = saved.revision;
        return true;
      },
      committed: async () => {
        const stored = await storage.readBuildPipelineTranscript("pipeline-1", session);
        return stored.status === "found" ? stored.messages : [];
      },
    });
  } finally {
    storage.close?.();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
}

describe("bounded refresh of a moving pipeline transcript", () => {
  test("a moving session makes one whole read, then refreshes from the window", async () => {
    await withCheckpoints(async ({ pass, committed, checkpoints }) => {
      const { bridge, provider, move } = fakeBridge(200);
      expect(await pass(provider)).toBe(true);
      expect(bridge.wholeReads).toBe(1);
      for (let index = 0; index < 10; index += 1) {
        move(index);
        expect(await pass(provider)).toBe(true);
        // A recovered transcript is the committed copy, read back from storage.
        expect(await committed()).toEqual(bridge.rows);
      }
      expect(bridge.wholeReads).toBe(1);
      expect(bridge.windowReads).toBe(10);
      // A quiet boundary reads nothing beyond the unchanged probe.
      expect(await pass(provider)).toBe(false);
      expect(bridge.windowReads).toBe(10);
      expect(checkpoints.retainedCopyStats().copies).toBe(1);
    });
  });

  test("a row revised before the window since the copy forces a whole read", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move, revise } = fakeBridge(80);
      await pass(provider);
      move(0);
      await pass(provider);
      expect(bridge.wholeReads).toBe(1);
      revise("row-3");
      await pass(provider);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
      // A repeated note still cannot certify the retained raw row.
      move(1);
      await pass(provider);
      expect(bridge.wholeReads).toBe(3);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("captures a second revision of an older row whose summary stays identical", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move } = fakeBridge(80);
      const image = (fileUrl: string) => ({
        type: "image",
        content: "/workspace/picture.png",
        fileUrl,
      });
      bridge.revisedIds.push("row-3");
      bridge.rows[3]!.parts = [image("data:image/png;base64,AAAA")];
      await pass(provider);
      const probe = () =>
        provider.transcriptSnapshot!("provider-session", {
          representation: "summary",
          limit: 4,
          targetBytes: 512 * 1024,
        });
      const before = await probe();
      bridge.rows[3]!.parts = [image("data:image/png;base64,BBBB")];
      move(1);
      const after = await probe();
      if ("unchanged" in before || "unchanged" in after) throw new Error("expected snapshots");
      expect(before.revisedMessages).toHaveLength(1);
      expect(after.revisedMessages).toEqual(before.revisedMessages);
      expect(await pass(provider)).toBe(true);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("falls back when an older row changes between the summary and raw reads", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move, revise } = fakeBridge(80);
      await pass(provider);
      move(0);
      bridge.beforeWindow = () => revise("row-3");
      await pass(provider);
      expect(bridge.windowReads).toBe(1);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("falls back when the raw window clips a newest row with no parts", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider } = fakeBridge(1);
      await pass(provider);
      bridge.rows[0] = row("row-0", "é".repeat(300 * 1024));
      bridge.revision += 1;
      await pass(provider);
      expect(bridge.windowReads).toBe(1);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("uses the provider's trimmed whole read when a splice crosses its byte limit", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move } = fakeBridge(80);
      const large = "é".repeat(255 * 1024);
      for (let index = 0; index < 32; index += 1) bridge.rows[index] = row(`row-${index}`, large);
      await pass(provider);
      expect((await committed()).length).toBe(80);
      move(0);
      bridge.rows[80] = row("moved-0", "é".repeat(80 * 1024));
      await pass(provider);
      expect(bridge.windowReads).toBe(1);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows.slice(1));
    });
  });

  test("a lost revision note (reconciliation token) forces a whole read", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move } = fakeBridge(80);
      await pass(provider);
      bridge.overflowVersion += 1;
      bridge.rows[2] = { ...bridge.rows[2]!, content: "note lost" };
      move(0);
      await pass(provider);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("a new history epoch forces a whole read", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move } = fakeBridge(80);
      await pass(provider);
      bridge.contentEpoch += 1;
      bridge.rows = bridge.rows.slice(10);
      move(0);
      await pass(provider);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("a copy whose head /messages trimmed is never spliced", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move } = fakeBridge(80);
      bridge.messagesHeadTrim = 5;
      await pass(provider);
      for (let index = 0; index < 3; index += 1) {
        move(index);
        await pass(provider);
        expect(await committed()).toEqual(bridge.rows.slice(5));
      }
      expect(bridge.wholeReads).toBe(4);
    });
  });

  test("a window whose first row lost parts to the byte bound forces a whole read", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider } = fakeBridge(40);
      await pass(provider);
      // One newest row larger than the window's byte target: the v1 window
      // keeps only that row, with parts cut.
      const last = bridge.rows.length - 1;
      bridge.rows[last] = {
        ...bridge.rows[last]!,
        parts: Array.from({ length: 64 }, (_, index) => ({
          type: "text",
          content: `${index}:${"y".repeat(16 * 1024)}`,
        })),
      };
      bridge.revision += 1;
      await pass(provider);
      expect(bridge.wholeReads).toBe(2);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("more new rows than the window holds forces a whole read", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const { bridge, provider, move } = fakeBridge(80);
      await pass(provider);
      for (let index = 0; index < 40; index += 1) move(index);
      await pass(provider);
      expect(bridge.wholeReads).toBe(2);
      expect(bridge.windowReads).toBe(0);
      expect(await committed()).toEqual(bridge.rows);
    });
  });

  test("a provider without the snapshot surface keeps the whole read", async () => {
    await withCheckpoints(async ({ pass, committed }) => {
      const rows = [row("a")];
      let wholeReads = 0;
      const provider = {
        messages: async () => {
          wholeReads += 1;
          return structuredClone(rows);
        },
      };
      await pass(provider);
      rows.push(row("b"));
      await pass(provider);
      expect(wholeReads).toBe(2);
      expect(await committed()).toEqual(rows);
    });
  });
});

describe("spliceTranscriptWindow", () => {
  const base = Array.from({ length: 6 }, (_, index) => row(`r${index}`));
  const state = (overrides: Partial<TranscriptSummaryState> = {}): TranscriptSummaryState => ({
    historyEpoch: "g:1",
    revision: 2,
    generation: "g",
    startIndex: 4,
    windowIds: ["r4", "r5", "r6"],
    revised: new Set(),
    ...overrides,
  });
  const window = (overrides: Record<string, unknown> = {}) => ({
    messages: [row("r4"), row("r5", "done"), row("r6")],
    historyStartIndex: 4,
    historyEpoch: "g:1",
    revision: 2,
    ...overrides,
  });

  test("replaces the copy's tail with the window", () => {
    expect(
      spliceTranscriptWindow({ base, baseState: state(), current: state(), window: window() }),
    ).toEqual([...base.slice(0, 4), row("r4"), row("r5", "done"), row("r6")]);
  });

  test.each([
    ["a part cut from the window's first row", {}, { omittedParts: 2 }],
    ["a summary window", {}, { representation: "summary" }],
    ["another epoch in the window", {}, { historyEpoch: "g:2" }],
    ["another epoch in the probe", { historyEpoch: "g:2" }, {}],
    ["a moved reconciliation token", { reconciliation: "lost" }, {}],
    ["a window at another position", {}, { historyStartIndex: 3 }],
    ["a window past the copy's newest row", {}, { historyStartIndex: 6 }],
    ["a newly revised row before the window", { revised: new Set(["r1"]) }, {}],
    ["a probe row outside the window", { windowIds: ["r4", "r5", "r7"] }, {}],
  ] as const)("refuses %s", (_name, current, overrides) => {
    expect(
      spliceTranscriptWindow({
        base,
        baseState: state(),
        current: state(current as Partial<TranscriptSummaryState>),
        window: window(overrides),
      }),
    ).toBeUndefined();
  });

  test("rejects an older revised row even when its note is repeated", () => {
    const revised = new Set(["r1"]);
    expect(
      spliceTranscriptWindow({
        base,
        baseState: state({ revised }),
        current: state({ revised }),
        window: window(),
      }),
    ).toBeUndefined();
  });
});

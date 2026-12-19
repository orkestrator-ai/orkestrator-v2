/**
 * The v2 lightweight transcript contract over the real session manager:
 * `GET /session/:id/transcript?version=2`, `/transcript/detail` and
 * `/transcript/page`. Authentication is the composition root's global
 * middleware and is asserted in `index-auth.test.ts`.
 */
import {
  createSession,
  evictIdleHydratedTranscripts,
  IDLE_TRANSCRIPT_EVICTION_MS,
  hydratePersistedSessionMessages,
  getSession,
  materializePersistedSession,
  mockSdkGetSessionInfo,
  mockSdkGetSessionMessages,
  PERSISTED_SDK_ID,
  peekSession,
  sdkSessionInfo,
  track,
  transcriptWithToolResult,
  waitFor,
} from "./session-manager-test-harness.js";
import { describe, expect, spyOn, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import { Hono } from "hono";
import {
  bridgeTranscriptContract,
  type BridgeTranscriptContractAdapter,
  type ContractMessage,
  type ContractReader,
} from "@orkestrator/protocol/node/bridge-transcript-contract";
import { markTranscriptChanged, resetTranscriptEpoch } from "./transcript-revision.js";
import { eventEmitter } from "./event-emitter.js";
import sessionRoutes from "../routes/session.js";
import { compressTranscriptReads } from "../routes/session-transcript.js";
import type { NormalizedMessage, NormalizedPart, SessionState } from "../types/index.js";

/*
 * Mounted the way the composition root mounts it, including the detail/page
 * compression it registers. Importing the real root here would load modules
 * the harness mocks for later suites in the same process.
 */
const app = new Hono();
compressTranscriptReads(app);
app.route("/session", sessionRoutes);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

const createdAt = "2026-09-27T00:00:00.000Z";

function textMessage(id: string, content = `message ${id}`): NormalizedMessage {
  return { id, role: "assistant", content, parts: [{ type: "text", content }], createdAt };
}

function toolMessage(id: string, output: string): NormalizedMessage {
  const part: NormalizedPart = {
    type: "tool-invocation",
    content: "Read file",
    toolName: "Read",
    toolUseId: `${id}-tool`,
    toolState: "success",
    toolOutput: output,
  };
  return { id, role: "assistant", content: "", parts: [part], createdAt };
}

function sessionWith(messages: NormalizedMessage[]): SessionState {
  const created = createSession("Fixed title");
  track(created.id);
  const session = getSession(created.id)!;
  session.messages.push(...messages);
  markTranscriptChanged(session);
  return session;
}

async function get(path: string, init?: RequestInit): Promise<Response> {
  return app.request(path, init);
}

async function read(path: string): Promise<Body> {
  const response = await get(path);
  expect(response.status).toBe(200);
  return response.json();
}

function transcriptPath(id: string, params: Record<string, string> = {}): string {
  return `/session/${encodeURIComponent(id)}/transcript?${new URLSearchParams(params)}`;
}

function detailPath(id: string, locator: string): string {
  return `/session/${encodeURIComponent(id)}/transcript/detail?${new URLSearchParams({ locator })}`;
}

function pagePath(id: string, params: Record<string, string>): string {
  return `/session/${encodeURIComponent(id)}/transcript/page?${new URLSearchParams(params)}`;
}

const bigOutput = "tool output line\n".repeat(20_000);

describe("GET /session/:id/transcript?version=2", () => {
  test("summarizes a large tool output so an earlier message keeps its place", async () => {
    const session = sessionWith([textMessage("earlier"), toolMessage("tool", bigOutput)]);
    const window = { limit: "100", targetBytes: String(128 * 1024) };

    const v1 = await read(transcriptPath(session.id, window));
    expect(v1.version).toBe(1);
    // The raw output alone overflows the window, so v1 drops what came before.
    expect(v1.value.messages.map((m: NormalizedMessage) => m.id)).not.toContain("earlier");

    const v2 = await read(transcriptPath(session.id, { ...window, version: "2" }));
    expect(v2).toMatchObject({
      version: 2,
      status: "snapshot",
      value: {
        startIndex: 0,
        complete: true,
        freshness: "current",
        title: "Fixed title",
        revision: v1.value.revision,
        contentEpoch: v1.value.contentEpoch,
        generation: v1.value.generation,
        capabilities: { details: true, pages: true },
      },
    });
    expect(v2.value.messages.map((m: NormalizedMessage) => m.id)).toEqual(["earlier", "tool"]);
    const summarized = v2.value.messages[1].parts[0];
    expect(summarized.toolOutput).toBeUndefined();
    expect(summarized.detail.fields).toEqual(["toolOutput"]);
    expect(summarized.detail.bytes).toBeGreaterThan(4 * 1024);
    expect(v2.value.historyCursor).toBeUndefined();
    expect(v2.token).not.toBe(v1.token);
  });

  test("answers unchanged for its own token, and never for a v1 token", async () => {
    const session = sessionWith([textMessage("a"), toolMessage("b", bigOutput)]);
    const first = await read(transcriptPath(session.id, { version: "2" }));
    expect(
      await read(transcriptPath(session.id, { version: "2", knownToken: first.token })),
    ).toEqual({ version: 2, status: "unchanged", token: first.token });
    const v1 = await read(transcriptPath(session.id));
    expect(v1.version).toBe(1);
    expect(
      (await read(transcriptPath(session.id, { version: "2", knownToken: v1.token }))).status,
    ).toBe("snapshot");
    // The v1 route still answers its own token unchanged, exactly as before.
    expect(await read(transcriptPath(session.id, { knownToken: v1.token }))).toEqual({
      version: 1,
      status: "unchanged",
      token: v1.token,
    });
  });

  test("an unchanged v2 read of a 1,000-row session visits no message", async () => {
    const session = sessionWith(
      Array.from({ length: 1_000 }, (_, index) => textMessage(`m${index}`)),
    );
    let visits = 0;
    for (const message of session.messages) {
      Object.defineProperty(message, "toJSON", {
        enumerable: false,
        value(this: NormalizedMessage) {
          visits += 1;
          return { ...this };
        },
      });
    }
    const first = await read(transcriptPath(session.id, { version: "2" }));
    expect(visits).toBeLessThanOrEqual(3 * 100);
    visits = 0;
    const unchanged = await read(
      transcriptPath(session.id, { version: "2", knownToken: first.token }),
    );
    expect(unchanged.status).toBe("unchanged");
    expect(visits).toBe(0);
  });
});

describe("revised rows before the live window", () => {
  test("a published change to a row outside the window travels with the next snapshot", async () => {
    const rows = Array.from({ length: 150 }, (_, index) => textMessage(`row-${index}`));
    const session = sessionWith(rows);
    const window = { limit: "100", targetBytes: String(512 * 1024), version: "2" };
    const before = await read(transcriptPath(session.id, window));
    expect(before.value.startIndex).toBe(50);
    expect(before.value.revisedMessages).toBeUndefined();

    // A late result lands on a row newer ones pushed out of the window.
    const early = session.messages[3]!;
    early.parts = [{ type: "text", content: "settled late" }];
    markTranscriptChanged(session);
    eventEmitter.emit({ type: "message.updated", sessionId: session.id, data: { message: early } });

    const after = await read(transcriptPath(session.id, { ...window, knownToken: before.token }));
    expect(after.status).toBe("snapshot");
    expect(after.value.revisedMessages.map((m: NormalizedMessage) => m.id)).toEqual(["row-3"]);
    expect(after.value.revisedMessages[0].parts[0].content).toBe("settled late");

    // A new history names none of the rows noted against the old one.
    resetTranscriptEpoch(session);
    const reset = await read(transcriptPath(session.id, window));
    expect(reset.value.revisedMessages).toBeUndefined();
  });
});

describe("GET /session/:id/transcript/detail", () => {
  async function locatorFor(session: SessionState): Promise<string> {
    const v2 = await read(transcriptPath(session.id, { version: "2" }));
    return v2.value.messages.at(-1).parts[0].detail.locator;
  }

  test("serves the exact body, then expired once the part changed", async () => {
    const session = sessionWith([toolMessage("tool", bigOutput)]);
    const locator = await locatorFor(session);
    const detail = await read(detailPath(session.id, locator));
    expect(detail).toMatchObject({ version: 1, status: "ok", detail: { toolOutput: bigOutput } });
    expect(detail.bytes).toBe(Buffer.byteLength(JSON.stringify({ toolOutput: bigOutput })));

    session.messages[0]!.parts[0]!.toolOutput = `${bigOutput}more`;
    markTranscriptChanged(session);
    expect(await read(detailPath(session.id, locator))).toEqual({ version: 1, status: "expired" });
  });

  test("a message that is no longer retained is missing", async () => {
    const session = sessionWith([textMessage("keep"), toolMessage("tool", bigOutput)]);
    const locator = await locatorFor(session);
    session.messages.pop();
    markTranscriptChanged(session);
    expect(await read(detailPath(session.id, locator))).toEqual({ version: 1, status: "missing" });
  });

  test("a malformed or absent locator is invalid", async () => {
    const session = sessionWith([toolMessage("tool", bigOutput)]);
    expect(await read(detailPath(session.id, "not-a-locator"))).toEqual({
      version: 1,
      status: "invalid",
    });
    expect(await read(`/session/${session.id}/transcript/detail`)).toEqual({
      version: 1,
      status: "invalid",
    });
  });

  test("compresses a large detail when the client accepts gzip", async () => {
    const session = sessionWith([toolMessage("tool", bigOutput)]);
    const locator = await locatorFor(session);
    // Set on the built request: the DOM test preload drops it from an init.
    const request = new Request(`http://localhost${detailPath(session.id, locator)}`);
    request.headers.set("Accept-Encoding", "gzip");
    const response = await app.request(request);
    expect(response.headers.get("Content-Encoding")).toBe("gzip");
    expect(response.headers.get("Vary")).toContain("Accept-Encoding");
    const decoded = JSON.parse(gunzipSync(Buffer.from(await response.arrayBuffer())).toString());
    expect(decoded.detail.toolOutput).toBe(bigOutput);
  });

  test("never compresses a detail for a client that asked for identity", async () => {
    // The backend asks a host bridge for `identity` (plan 1013).
    const session = sessionWith([toolMessage("tool", bigOutput)]);
    const locator = await locatorFor(session);
    const request = new Request(`http://localhost${detailPath(session.id, locator)}`);
    request.headers.set("Accept-Encoding", "identity");
    const response = await app.request(request);
    expect(response.headers.get("Content-Encoding")).toBeNull();
    expect((await response.json()).detail.toolOutput).toBe(bigOutput);
  });
});

describe("GET /session/:id/transcript/page", () => {
  test("walks from the history cursor to the start with advancing cursors", async () => {
    const session = sessionWith(
      Array.from({ length: 250 }, (_, index) => textMessage(`m${index}`)),
    );
    const v2 = await read(transcriptPath(session.id, { version: "2" }));
    expect(v2.value.startIndex).toBe(150);
    const ids: string[] = v2.value.messages.map((m: NormalizedMessage) => m.id);
    let cursor: string | undefined = v2.value.historyCursor;
    const starts: number[] = [];
    while (cursor) {
      const page = await read(pagePath(session.id, { cursor, limit: "100" }));
      expect(page.status).toBe("page");
      expect(page.contentEpoch).toBe(v2.value.contentEpoch);
      expect(page.nextCursor).not.toBe(cursor);
      starts.push(page.startIndex);
      ids.unshift(...page.messages.map((m: NormalizedMessage) => m.id));
      if (!page.nextCursor) expect(page).toMatchObject({ startIndex: 0, complete: true });
      cursor = page.nextCursor;
    }
    expect(starts).toEqual([50, 0]);
    expect(ids).toEqual(Array.from({ length: 250 }, (_, index) => `m${index}`));
  });

  test("a cursor from a previous content epoch has expired", async () => {
    const session = sessionWith(
      Array.from({ length: 150 }, (_, index) => textMessage(`m${index}`)),
    );
    const v2 = await read(transcriptPath(session.id, { version: "2" }));
    resetTranscriptEpoch(session);
    expect(await read(pagePath(session.id, { cursor: v2.value.historyCursor }))).toEqual({
      version: 1,
      status: "expired",
    });
    expect(await read(pagePath(session.id, { cursor: "garbage" }))).toEqual({
      version: 1,
      status: "invalid",
    });
  });

  test("detail and page never hydrate a preview", async () => {
    const state = await materializePersistedSession();
    expect(state.persistedMessagesLoaded).toBe(false);
    mockSdkGetSessionMessages.mockClear();
    expect((await read(pagePath(state.id, { cursor: "garbage" }))).status).toBe("invalid");
    expect((await read(detailPath(state.id, "garbage"))).status).toBe("invalid");
    expect(state.persistedMessagesLoaded).toBe(false);
    expect(mockSdkGetSessionMessages).not.toHaveBeenCalled();
  });
});

describe("unknown sessions", () => {
  test("detail and page answer in band; the summary route keeps its 404", async () => {
    const detail = await get(detailPath("session-unknown", "bd1.x"));
    expect(detail.status).toBe(200);
    expect(await detail.json()).toEqual({ version: 1, status: "missing" });
    const page = await get(pagePath("session-unknown", { cursor: "bp1.x" }));
    expect(page.status).toBe(200);
    expect(await page.json()).toEqual({ version: 1, status: "expired" });
    expect((await get(transcriptPath("session-unknown", { version: "2" }))).status).toBe(404);
    // An unknown sub-path is still not a route.
    expect((await get("/session/session-unknown/transcript/other")).status).toBe(404);
  });
  test.each([
    { code: "invalid", status: 400 },
    { code: "conflict", status: 409 },
    { code: undefined, status: 500 },
  ])(
    "materialization failure returns $status and a later summary request retries",
    async ({ code, status }) => {
      const bridgeId = track(`session-${PERSISTED_SDK_ID}`);
      const log = spyOn(console, "error").mockImplementation(() => {});
      mockSdkGetSessionInfo.mockRejectedValueOnce(
        Object.assign(new Error("SDK materialization failed"), { code }),
      );
      try {
        const failed = await get(transcriptPath(bridgeId, { version: "2" }));
        expect(failed.status).toBe(status);
        expect(await failed.json()).toEqual({ error: "SDK materialization failed" });
        expect(peekSession(bridgeId)).toBeUndefined();

        mockSdkGetSessionInfo.mockImplementation(async () => sdkSessionInfo());
        const retried = await read(transcriptPath(bridgeId, { version: "2" }));
        expect(retried.status).toBe("snapshot");
        const state = peekSession(bridgeId)!;
        await waitFor(() => state.persistedMessagesLoaded === true && !state.persistedHydration);
        expect(mockSdkGetSessionInfo).toHaveBeenCalledTimes(2);
      } finally {
        log.mockRestore();
      }
    },
  );

  test("previews idle rows under rollout ids until the full read replaces them", async () => {
    const state = await materializePersistedSession();
    mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
    await hydratePersistedSessionMessages(state.id);
    const expected = state.messages.map((m) => m.id);
    const last = state.messages.at(-1)!;
    state.messages = [
      {
        ...last,
        id: "live-prompt",
        content: "cached",
        parts: [{ type: "text", content: "cached" }],
      },
    ];
    evictIdleHydratedTranscripts(Date.now() + IDLE_TRANSCRIPT_EVICTION_MS + 1);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mockSdkGetSessionMessages.mockImplementation(async () => {
      await gate;
      return transcriptWithToolResult();
    });
    const path = transcriptPath(state.id, { version: "2" });
    const preview = await read(path);
    release();
    expect(preview.value).toMatchObject({
      complete: false,
      freshness: "cached",
      messages: [{ id: last.id, content: "cached" }],
    });
    await waitFor(() => state.persistedMessagesLoaded === true);
    const full = await read(transcriptPath(state.id, { version: "2", knownToken: preview.token }));
    expect(full.value).toMatchObject({ complete: true, freshness: "current" });
    expect(full.value.messages.map((m: NormalizedMessage) => m.id)).toEqual(expected);
    expect(full.value.messages.at(-1).content).toBe(last.content);
  });

  test("failed background hydration stays retryable and the hydrated token invalidates the preview", async () => {
    const state = await materializePersistedSession();
    const log = spyOn(console, "warn").mockImplementation(() => {});
    mockSdkGetSessionMessages.mockRejectedValueOnce(new Error("SDK hydration failed"));
    try {
      const preview = await read(transcriptPath(state.id, { version: "2" }));
      expect(preview.value.complete).toBe(false);
      await waitFor(() => log.mock.calls.length > 0);
      expect(state.persistedHydration).toBeUndefined();
      expect(state.persistedMessagesLoaded).toBe(false);
      expect(mockSdkGetSessionMessages).toHaveBeenCalledTimes(1);

      mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
      const retry = await read(
        transcriptPath(state.id, { version: "2", knownToken: preview.token }),
      );
      expect(retry).toMatchObject({ status: "unchanged", token: preview.token });
      await waitFor(() => state.persistedMessagesLoaded === true && !state.persistedHydration);
      const hydrated = await read(
        transcriptPath(state.id, { version: "2", knownToken: preview.token }),
      );
      expect(hydrated.status).toBe("snapshot");
      expect(hydrated.token).not.toBe(preview.token);
      expect(hydrated.value.complete).toBe(true);
      expect(hydrated.value.freshness).toBe("current");
      expect(hydrated.value.messages.length).toBeGreaterThan(0);
      expect(mockSdkGetSessionMessages).toHaveBeenCalledTimes(2);
    } finally {
      log.mockRestore();
    }
  });

  // A persisted session that is not resident (after a bridge restart) used
  // to answer 404 here, and only the backend's since-retired `/messages`
  // fallback loaded it. The summary route now materializes it, so 404 means
  // missing (0050 item 3), which the backend relies on (#2285).
  test("the summary route materializes a persisted session, serves its preview, then hydrates", async () => {
    const bridgeId = track(`session-${PERSISTED_SDK_ID}`);
    mockSdkGetSessionInfo.mockImplementation(async () => sdkSessionInfo());
    mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
    try {
      expect(peekSession(bridgeId)).toBeUndefined();
      const preview = await read(transcriptPath(bridgeId, { version: "2", limit: "100" }));
      expect(preview.status).toBe("snapshot");
      expect(preview.value.complete).toBe(false);
      expect(preview.value.freshness).toBe("cached");
      const state = peekSession(bridgeId);
      expect(state).toBeDefined();
      await waitFor(() => state!.persistedMessagesLoaded !== false && !state!.persistedHydration);
      const hydrated = await read(transcriptPath(bridgeId, { version: "2", limit: "100" }));
      expect(hydrated.token).not.toBe(preview.token);
      expect(hydrated.value.complete).toBe(true);
      expect(hydrated.value.freshness).toBe("current");
      expect(hydrated.value.messages.length).toBeGreaterThan(0);
    } finally {
      mockSdkGetSessionMessages.mockImplementation(async () => []);
    }
  });
});

function reader(target: Hono): ContractReader {
  return async (path) => {
    const response = await target.request(path);
    expect(response.status).toBe(200);
    return response.json();
  };
}

let restarts = 0;

/**
 * The contract over the real Claude session routes and session manager.
 *
 * A rewrite is what every wholesale replacement here does — a conversation
 * reset, an eviction, a hydration: install a different array and start a new
 * transcript epoch. A restart mounts a freshly evaluated `routes/session.ts`,
 * so a new process generation, over the same resident session.
 */
function claudeContractAdapter(): BridgeTranscriptContractAdapter<SessionState> {
  const toClaude = (message: ContractMessage) => structuredClone(message) as NormalizedMessage;
  return {
    read: reader(app),
    async seed(messages) {
      return sessionWith(messages.map(toClaude));
    },
    append(session, message) {
      session.messages.push(toClaude(message));
      markTranscriptChanged(session);
    },
    setToolOutput(session, messageId, output) {
      const message = session.messages.find((candidate) => candidate.id === messageId)!;
      message.parts[0]!.toolOutput = output;
      markTranscriptChanged(session);
    },
    rewrite(session) {
      session.messages = session.messages.slice(0, 200);
      resetTranscriptEpoch(session);
    },
    async restart(session) {
      restarts += 1;
      const specifier = `../routes/session.js?contract-restart=${restarts}`;
      const fresh = (await import(specifier)) as typeof import("../routes/session.js");
      const restarted = new Hono();
      compressTranscriptReads(restarted);
      restarted.route("/session", fresh.default);
      return { read: reader(restarted), session };
    },
  };
}

describe("Claude: shared v2 transcript contract", () => {
  for (const scenario of bridgeTranscriptContract) {
    test(scenario.name, async () => {
      await scenario.run(claudeContractAdapter());
    });
  }
});

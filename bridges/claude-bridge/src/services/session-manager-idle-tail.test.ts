/**
 * The idle transcript preview (`idle-transcript-tail.ts`) through the real
 * session manager and transcript routes: what a read shows between idle
 * eviction and the full read that replaces the preview, while a prompt, a
 * local `/steer` reply or a detail, output or page read arrives in between.
 */
import {
  IDLE_TRANSCRIPT_EVICTION_MS,
  evictIdleHydratedTranscripts,
  hydratePersistedSessionMessages,
  materializePersistedSession,
  mockSdkGetSessionMessages,
  nextQueryCall,
  sendPrompt,
  transcriptWithToolResult,
  waitFor,
  withTemporaryClaudeHome,
} from "./session-manager-test-harness.js";
import { describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { answerIdleSteerPrompt } from "./session-manager.js";
import { IDLE_TAIL_SESSIONS, idleTranscriptTail } from "./idle-transcript-tail.js";
import { resetTranscriptEpoch } from "./transcript-revision.js";
import sessionRoutes from "../routes/session.js";
import type { NormalizedMessage, SessionState } from "../types/index.js";

const app = new Hono();
app.route("/session", sessionRoutes);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Body = any;

async function read(path: string): Promise<Body> {
  const response = await app.request(path);
  expect(response.status).toBe(200);
  return response.json();
}

function route(id: string, segment: string, params: Record<string, string>): string {
  return `/session/${encodeURIComponent(id)}/transcript${segment}?${new URLSearchParams(params)}`;
}

function ids(value: { messages: NormalizedMessage[] }): string[] {
  return value.messages.map((message) => message.id);
}

let sequence = 0;

/** A hydrated session that the idle sweep has just evicted, preview kept. */
async function evictedSession(
  rows?: (state: SessionState) => NormalizedMessage[],
): Promise<SessionState> {
  mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
  sequence += 1;
  const state = await materializePersistedSession({
    sessionId: `22222222-3333-4444-8555-${sequence.toString(16).padStart(12, "0")}`,
  });
  await hydratePersistedSessionMessages(state.id);
  if (rows) {
    state.messages = rows(state);
    resetTranscriptEpoch(state);
  }
  state.lastAccessedAt = Date.now() - IDLE_TRANSCRIPT_EVICTION_MS - 1;
  expect(evictIdleHydratedTranscripts()).toContain(state.id);
  expect(idleTranscriptTail(state)).toBeDefined();
  return state;
}

/** Every SDK read from here waits for the returned release. */
function gateSdkReads(): { release: () => void; fail: (error: Error) => void } {
  let release!: () => void;
  let fail!: (error: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    release = resolve;
    fail = reject;
  });
  mockSdkGetSessionMessages.mockImplementation(async () => {
    await gate;
    return transcriptWithToolResult();
  });
  return { release, fail };
}

describe("a prompt over an evicted session", () => {
  test("keeps the preview visible until its own read installs the full history", async () => {
    let hydratedIds: string[] = [];
    const state = await evictedSession((session) => {
      hydratedIds = ids(session);
      return session.messages;
    });
    const { release } = gateSdkReads();
    // The summary read starts the background hydration the prompt then shares.
    const preview = await read(route(state.id, "", { version: "2" }));
    expect(preview.value).toMatchObject({ complete: false, freshness: "cached" });
    const tailIds = ids(preview.value);
    expect(tailIds.length).toBeGreaterThan(0);

    const prompt = sendPrompt(state.id, "continue");
    await waitFor(() => state.persistedMessagesLoaded === true);
    expect(state.persistedHydration).toBeDefined();
    const claimed = await read(route(state.id, "", { version: "2", knownToken: preview.token }));
    expect(claimed.status).toBe("snapshot");
    expect(claimed.value).toMatchObject({ complete: false, freshness: "cached" });
    expect(ids(claimed.value)).toEqual(tailIds);

    release();
    const call = await nextQueryCall();
    await waitFor(() => state.messages.some((message) => message.content === "continue"));
    expect(idleTranscriptTail(state)).toBeUndefined();
    const installed = await read(route(state.id, "", { version: "2", knownToken: claimed.token }));
    expect(installed.value).toMatchObject({ complete: true, freshness: "current" });
    const installedIds = ids(installed.value);
    expect(installedIds.slice(0, hydratedIds.length)).toEqual(hydratedIds);
    expect(installed.value.messages.at(-1).content).toBe("continue");
    expect(new Set(installedIds).size).toBe(installedIds.length);

    call.push({ type: "result", subtype: "success" });
    call.finish();
    await prompt;
  });
});

describe("an idle /steer over an evicted session", () => {
  test("shows the local pair after the preview while hydration is blocked or failing", async () => {
    // The local pair is written to durable preferences.
    await withTemporaryClaudeHome("claude-idle-tail-steer-", async () => {
      const warn = spyOn(console, "warn").mockImplementation(() => {});
      try {
        const state = await evictedSession();
        const { fail } = gateSdkReads();
        const preview = await read(route(state.id, "", { version: "2" }));
        const tailIds = ids(preview.value);

        await answerIdleSteerPrompt(state, "/steer keep going", "steer-1");
        expect(state.persistedMessagesLoaded).toBe(false);
        const steered = await read(
          route(state.id, "", { version: "2", knownToken: preview.token }),
        );
        expect(steered.status).toBe("snapshot");
        expect(steered.value).toMatchObject({ complete: false, freshness: "cached" });
        const local = ids(steered.value).slice(tailIds.length);
        expect(ids(steered.value).slice(0, tailIds.length)).toEqual(tailIds);
        expect(local).toHaveLength(2);
        expect(steered.value.messages.at(-1).content).toContain("no active Claude turn");

        // The blocked read fails: the pair stays visible for the retry.
        fail(new Error("SDK hydration failed"));
        await waitFor(() => state.persistedHydration === undefined);
        expect(state.persistedMessagesLoaded).toBe(false);
        mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
        const retried = await read(route(state.id, "", { version: "2" }));
        expect(ids(retried.value)).toEqual([...tailIds, ...local]);

        await waitFor(() => state.persistedMessagesLoaded === true && !state.persistedHydration);
        const hydrated = await read(route(state.id, "", { version: "2" }));
        expect(hydrated.value).toMatchObject({ complete: true, freshness: "current" });
        const hydratedIds = ids(hydrated.value);
        for (const id of [...tailIds, ...local]) {
          expect(hydratedIds.filter((candidate) => candidate === id)).toHaveLength(1);
        }
      } finally {
        warn.mockRestore();
      }
    });
  });
});

describe("detail, output and page reads over an evicted session", () => {
  const output = "tool output line\n".repeat(1_000);

  function rowsWithHistory(state: SessionState): NormalizedMessage[] {
    const sample = state.messages.find((message) => message.role === "assistant")!;
    const text = Array.from({ length: 150 }, (_, i) => ({
      ...sample,
      id: `text-${i}`,
      sdkUuid: `00000000-0000-4000-8000-${(0x100 + i).toString(16).padStart(12, "0")}`,
      content: `row ${i}`,
      parts: [{ type: "text" as const, content: `row ${i}` }],
    }));
    const tool: NormalizedMessage = {
      ...sample,
      id: "tool-row",
      sdkUuid: "00000000-0000-4000-8000-000000000fff",
      content: "",
      parts: [
        {
          type: "tool-invocation",
          content: "Read file",
          toolName: "Read",
          toolUseId: "tool-row-use",
          toolState: "success",
          toolOutput: output,
        },
      ],
    };
    return [...text, tool];
  }

  test("serve tail rows by their preview locators and expire hydrated cursors", async () => {
    const state = await evictedSession((session) => rowsWithHistory(session));
    const { release } = gateSdkReads();
    const preview = await read(route(state.id, "", { version: "2" }));
    expect(preview.value.contentEpoch).toMatch(/^preview:/);
    const toolRow = preview.value.messages.at(-1);
    expect(toolRow.id).toBe("00000000-0000-4000-8000-000000000fff");
    const locator: string = toolRow.parts[0].detail.locator;

    const detail = await read(route(state.id, "/detail", { locator }));
    expect(detail).toMatchObject({ status: "ok", detail: { toolOutput: output } });
    const slice = await read(route(state.id, "/output", { locator, mode: "tail", limit: "1024" }));
    expect(slice.status).toBe("ok");
    expect(slice.text.length).toBeGreaterThan(0);
    expect(output.endsWith(slice.text)).toBe(true);

    release();
    await waitFor(() => state.persistedMessagesLoaded === true && !state.persistedHydration);
    expect((await read(route(state.id, "/detail", { locator }))).status).not.toBe("ok");
    const after = await read(route(state.id, "/output", { locator, mode: "tail", limit: "1024" }));
    expect(after.status).not.toBe("ok");
  });

  test("a page cursor from the hydrated history expires against the preview", async () => {
    mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
    sequence += 1;
    const state = await materializePersistedSession({
      sessionId: `22222222-3333-4444-8555-${sequence.toString(16).padStart(12, "0")}`,
    });
    await hydratePersistedSessionMessages(state.id);
    state.messages = rowsWithHistory(state);
    resetTranscriptEpoch(state);
    const hydrated = await read(route(state.id, "", { version: "2" }));
    expect(hydrated.value.contentEpoch).toMatch(/^hydrated:/);
    const cursor: string = hydrated.value.historyCursor;
    expect(cursor).toBeDefined();
    expect((await read(route(state.id, "/page", { cursor }))).status).toBe("page");

    state.lastAccessedAt = Date.now() - IDLE_TRANSCRIPT_EVICTION_MS - 1;
    expect(evictIdleHydratedTranscripts()).toContain(state.id);
    expect(idleTranscriptTail(state)).toBeDefined();
    expect(await read(route(state.id, "/page", { cursor }))).toEqual({
      version: 1,
      status: "expired",
    });
  });
});

describe("the idle preview session bound", () => {
  test("drops the least recently read preview once the session count is exceeded", async () => {
    const now = Date.now();
    const states: SessionState[] = [];
    mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
    for (let i = 0; i <= IDLE_TAIL_SESSIONS; i++) {
      sequence += 1;
      const state = await materializePersistedSession({
        sessionId: `33333333-4444-4555-8666-${sequence.toString(16).padStart(12, "0")}`,
      });
      await hydratePersistedSessionMessages(state.id);
      // Session 7 is the least recently read; every tail is tiny.
      state.lastAccessedAt = now - IDLE_TRANSCRIPT_EVICTION_MS - (i === 7 ? 20_000 : 10_000) + i;
      states.push(state);
    }
    const oldest = states[7]!;
    evictIdleHydratedTranscripts(now);
    const kept = states.filter((state) => idleTranscriptTail(state));
    expect(kept).toHaveLength(IDLE_TAIL_SESSIONS);
    expect(idleTranscriptTail(oldest)).toBeUndefined();
    const bytes = kept.reduce((sum, state) => sum + idleTranscriptTail(state)!.bytes, 0);
    expect(bytes).toBeLessThan(IDLE_TAIL_SESSIONS * 64 * 1024);
    // Its preview tokens expire with the preview.
    const preview = await read(route(oldest.id, "", { version: "2" }));
    expect(preview.value.messages).toEqual([]);
  });
});

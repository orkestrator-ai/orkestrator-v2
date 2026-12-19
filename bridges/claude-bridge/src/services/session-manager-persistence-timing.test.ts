/**
 * Content-free hydration timings (`claude.hydrated`, `claude.evicted`): the
 * open ID from the bridge header, the rollout size the listing reported for
 * the first hydration only, and never any transcript text.
 */
import { expect, test } from "bun:test";
import { activeRead } from "@orkestrator/protocol/node/open-timing";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
// The harness installs its module mocks on evaluation, so it loads first.
import {
  IDLE_TRANSCRIPT_EVICTION_MS,
  evictIdleHydratedTranscripts,
  hydratePersistedSessionMessages,
  materializePersistedSession,
  mockSdkGetSessionMessages,
  transcriptWithToolResult,
} from "./session-manager-test-harness.js";

test("hydration logs its open ID, rows and first-hydration size; rehydration omits a stale size", async () => {
  const logs = captureLogs();
  try {
    mockSdkGetSessionMessages.mockImplementation(async () => transcriptWithToolResult());
    const state = await materializePersistedSession({
      sessionId: "22222222-3333-4444-8555-000000000001",
      fileSize: 4_096,
    });
    const openId = "7a6b5c4d-3e2f-4a1b-9c8d-7e6f5a4b3c2d";
    await activeRead.run({ openId }, () => hydratePersistedSessionMessages(state.id));
    // The session gains turns and is evicted while idle.
    state.lastAccessedAt = Date.now() - IDLE_TRANSCRIPT_EVICTION_MS - 1;
    expect(evictIdleHydratedTranscripts()).toEqual([state.id]);
    await hydratePersistedSessionMessages(state.id);

    const hydrated = logs.records().filter((r) => r.event === "claude.hydrated");
    // Neither sample is folded away, even within the same minute.
    expect(hydrated).toHaveLength(2);
    expect(hydrated[0]?.fields).toMatchObject({ openId, rolloutBytes: 4_096, folded: 0 });
    expect(hydrated[0]?.fields?.rows).toBeGreaterThan(0);
    expect(hydrated[1]?.fields?.openId).toBeUndefined();
    expect(hydrated[1]?.fields?.rolloutBytes).toBeUndefined();
    const evicted = logs.records().find((r) => r.event === "claude.evicted");
    expect(evicted?.fields).toMatchObject({ evicted: 1 });
    expect(evicted?.fields?.scanned).toBeGreaterThanOrEqual(1);
    // Content-free: no transcript text reaches the log.
    for (const message of state.messages)
      for (const part of message.parts ?? [])
        if ("text" in part && typeof part.text === "string" && part.text.length > 3)
          expect(logs.lines.join("\n")).not.toContain(part.text);
  } finally {
    logs.restore();
  }
});

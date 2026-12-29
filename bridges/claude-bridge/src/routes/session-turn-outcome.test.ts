// A caller told that a turn failed may replace the bridge at once (a container
// tab opened after a backend restart does). So no route may report the end of a
// turn before the preferences file, all the next process has, says the same.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import {
  PERSISTED_SDK_ID,
  materializePersistedSession,
  nextQueryCall,
  readSessionPreferences,
  sendPrompt,
  settleSessionPreferenceWritesForTesting,
  withTemporaryClaudeHome,
} from "../services/session-manager-test-harness.js";
import { sessions } from "../services/session-manager-core.js";
import { setBeforeOwnedFilePublishForTesting } from "../services/session-preferences.js";

const envKeys = ["CLAUDE_BRIDGE_NO_SERVER", "CLAUDE_BRIDGE_AUTH_DISABLED_FOR_TESTING"] as const;
const originalEnv = Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
for (const key of envKeys) process.env[key] = "1";
const { app } = await import("../index.js");
const { turnOutcomeRecorded } = await import("../services/session-manager-turn-interruption.js");

afterAll(() => {
  for (const key of envKeys) {
    const original = originalEnv[key];
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
});

afterEach(() => setBeforeOwnedFilePublishForTesting(null));

const base = `/session/session-${PERSISTED_SDK_ID}`;

describe("reporting the end of a turn", () => {
  test.each([
    ["GET /session/:id", base, { status: "error", failureReason: "authentication" }],
    ["GET /session/:id/liveness", `${base}/liveness`, { status: "error" }],
    ["GET /session/:id/activity", `${base}/activity`, { turnFailed: true }],
    ["GET /session/list", "/session/list", { sessions: [{ status: "error" }] }],
  ] as const)("%s waits until a replacement would report it too", async (_name, path, expected) => {
    await withTemporaryClaudeHome("claude-turn-outcome-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "work", { requestId: "refused" });
      const call = await nextQueryCall();
      // The running mark is on disk; hold back every write after it.
      await settleSessionPreferenceWritesForTesting();
      expect((await readSessionPreferences(PERSISTED_SDK_ID))?.turnInFlight).toBeDefined();
      const held = Promise.withResolvers<void>();
      setBeforeOwnedFilePublishForTesting(() => held.promise);
      try {
        const text = "Not logged in";
        call.push({
          type: "assistant",
          uuid: "refusal",
          parent_tool_use_id: null,
          error: "authentication_failed",
          message: {
            id: "msg-refusal",
            role: "assistant",
            model: "<synthetic>",
            content: [{ type: "text", text }],
          },
        });
        call.push({ type: "result", subtype: "success", is_error: true, result: text });
        call.finish();
        await expect(prompt).rejects.toThrow();
        expect(state.status).toBe("error");

        // Resolves once the route looks at the pending write; a route that does
        // not wait for it never does, and the test times out.
        const waiting = Promise.withResolvers<void>();
        let pending = state.turnOutcomeWrite;
        expect(pending).toBeDefined();
        Object.defineProperty(state, "turnOutcomeWrite", {
          configurable: true,
          enumerable: true,
          get: () => {
            waiting.resolve();
            return pending;
          },
          set: (write: typeof pending) => {
            pending = write;
          },
        });
        const order: string[] = [];
        const read = Promise.resolve(app.request(path)).then((response) => {
          order.push("answered");
          return response.json();
        });
        await waiting.promise;
        order.push("written");
        held.resolve();
        expect(await read).toMatchObject(expected);
        expect(order).toEqual(["written", "answered"]);

        // Replaced on that answer, with no further wait.
        sessions.delete(state.id);
        const replacement = await materializePersistedSession();
        expect(replacement).not.toBe(state);
        expect(replacement).toMatchObject({ status: "error", failureReason: "authentication" });
        expect(replacement.interruption).toBeUndefined();
      } finally {
        held.resolve();
      }
    });
  });

  test("a write that never finishes does not hide the outcome", async () => {
    await turnOutcomeRecorded({ turnOutcomeWrite: new Promise<void>(() => {}) }, 5);
    await turnOutcomeRecorded(undefined);
  });
});

import { afterEach, describe, expect, test } from "bun:test";

import {
  PERSISTED_SDK_ID,
  abortSession,
  getSession,
  hydratePersistedSessionMessages,
  materializePersistedSession,
  mockSdkGetSessionMessages,
  mockSdkListSessions,
  reconcilePersistedSessions,
  createPromptTurnForTesting,
  releaseWithBackgroundWork,
  nextQueryCall,
  readSessionPreferences,
  sendPrompt,
  settleSessionPreferenceWritesForTesting,
  updateSessionPreferences,
  waitFor,
  withTemporaryClaudeHome,
  type SdkSessionMessage,
} from "./session-manager-test-harness.js";
import { setClaudeRuntimeIdleTimingForTesting } from "./session-manager-runtime-idle.js";
import { sessions } from "./session-manager-core.js";
import {
  type ClaudeTurnFailureRecord,
  type ClaudeTurnInFlightMark,
  MAX_STORED_TURN_ERROR_CHARS,
  setBeforeOwnedFilePublishForTesting,
} from "./session-preferences.js";
import { resetProcessIdentityCacheForTesting } from "./process-identity.js";
import {
  HAS_PROC,
  HAS_PS,
  recordedIdentity,
  spawnLiveOwner,
  stopLiveOwners,
} from "./process-identity-test-harness.js";

// Loaded after the harness so they bind to the same mocked session-manager graph.
const {
  CLAUDE_RESTARTED_MID_TURN_MESSAGE,
  bridgeInstanceIdForTesting,
  claudeProcessKilledMessage,
  killedClaudeProcessSignal,
  reconcileRestoredTurnFailure,
  syncTurnInFlightMark,
} = await import("./session-manager-turn-interruption.js");
const { closeSessionRetainingHistory } = await import("./session-manager-close.js");
const { answerIdleSteerPrompt } = await import("./session-manager-catalog.js");

/** The mark writes are fire-and-forget, so wait for the file to agree. */
async function storedMark(
  expected: "present" | "absent",
  timeoutMs = 2_000,
  owner?: string,
  requestId?: string,
): Promise<ClaudeTurnInFlightMark | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const mark = (await readSessionPreferences(PERSISTED_SDK_ID))?.turnInFlight;
    if (
      (mark !== undefined) === (expected === "present") &&
      (!owner || mark?.bridgeInstanceId === owner) &&
      (!requestId || mark?.requestId === requestId)
    )
      return mark;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the mark to be ${expected}`);
    await Bun.sleep(10);
  }
}

/** A pid that belonged to a process which has since exited. */
async function deadPid(): Promise<number> {
  const child = Bun.spawn(["true"]);
  await child.exited;
  return child.pid;
}

/** What a bridge process that died mid-turn leaves behind. */
async function leaveMarkFromDeadBridge(pid?: number, requestId?: string): Promise<void> {
  await updateSessionPreferences(PERSISTED_SDK_ID, {
    turnInFlight: {
      bridgeInstanceId: "a-bridge-that-died",
      pid: pid ?? (await deadPid()),
      startedAt: Date.now() - 60_000,
      ...(requestId ? { requestId } : {}),
    },
  });
}

/** The process exit: memory goes, the preferences file stays. */
function forgetInMemory(sessionId: string): void {
  sessions.delete(sessionId);
}

function killedBySignal(signal: string): Error {
  return Object.assign(new Error(`Claude Code process terminated by signal ${signal}`), {
    errorClass: "process_killed_by_signal",
    signal,
  });
}

describe("turn-in-flight mark", () => {
  test("a new turn renames the mark this process already owns", async () => {
    await withTemporaryClaudeHome("claude-turn-mark-rename-", async () => {
      const session = await materializePersistedSession();
      session.status = "running";
      try {
        syncTurnInFlightMark(session, { started: true, requestId: "first-turn" });
        const first = await storedMark(
          "present",
          2_000,
          bridgeInstanceIdForTesting(),
          "first-turn",
        );
        expect(first?.requestId).toBe("first-turn");
        expect(session.turnInFlightMarkOwned).toBe(true);

        syncTurnInFlightMark(session, { started: true, requestId: "new-turn" });
        const next = await storedMark("present", 2_000, bridgeInstanceIdForTesting(), "new-turn");
        expect(next).toMatchObject({
          bridgeInstanceId: first!.bridgeInstanceId,
          pid: process.pid,
          requestId: "new-turn",
        });
        expect(session.turnInFlightMarkRequestId).toBe("new-turn");
      } finally {
        session.status = "idle";
        syncTurnInFlightMark(session);
        await storedMark("absent");
      }
    });
  });

  test("is written while a turn runs and cleared when it completes", async () => {
    await withTemporaryClaudeHome("claude-turn-mark-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "work", { requestId: "mark-turn" });
      const call = await nextQueryCall();

      const mark = await storedMark("present");
      expect(mark?.bridgeInstanceId).toBe(bridgeInstanceIdForTesting());
      expect(mark?.pid).toBe(process.pid);
      // Names the turn's request, so a later process can too.
      expect(mark?.requestId).toBe("mark-turn");

      call.push({ type: "result", subtype: "success", result: "done" });
      call.finish();
      await prompt;
      await storedMark("absent");
      expect(getSession(state.id)?.status).toBe("idle");
    });
  });

  test("a user stop clears it, so a later restart does not blame the restart", async () => {
    await withTemporaryClaudeHome("claude-turn-mark-abort-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "work", { requestId: "mark-abort" });
      await nextQueryCall();
      await storedMark("present");

      expect(abortSession(state.id)).toBe(true);
      await prompt.catch(() => {});
      await storedMark("absent");
      expect(getSession(state.id)?.interruption).toBeUndefined();
    });
  });

  test("a tab close clears it", async () => {
    await withTemporaryClaudeHome("claude-turn-mark-close-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "work", { requestId: "mark-close" });
      await nextQueryCall();
      await storedMark("present");

      await expect(closeSessionRetainingHistory(state.id)).resolves.toBe("closed");
      await prompt.catch(() => {});
      await storedMark("absent");

      const reopened = await materializePersistedSession();
      expect(reopened.status).toBe("idle");
      expect(reopened.interruption).toBeUndefined();
    });
  });

  test("an ordinary failure clears it and is not an interruption", async () => {
    await withTemporaryClaudeHome("claude-turn-mark-fail-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "work", { requestId: "mark-fail" });
      const call = await nextQueryCall();
      await storedMark("present");

      call.fail(new Error("Claude Code process exited with code 1"));
      await expect(prompt).rejects.toThrow(/exited with code 1/);
      await storedMark("absent");
      const failed = getSession(state.id)!;
      expect(failed.status).toBe("error");
      expect(failed.error).toBe("Claude Code process exited with code 1");
      expect(failed.interruption).toBeUndefined();
    });
  });
});

describe("restoring a session a restart cut short", () => {
  afterEach(async () => {
    resetProcessIdentityCacheForTesting();
    await stopLiveOwners();
  });

  test("reports the turn failed with interruption restart, then a new turn continues it", async () => {
    await withTemporaryClaudeHome("claude-turn-restored-", async () => {
      await leaveMarkFromDeadBridge(undefined, "cut-short");
      const restored = await materializePersistedSession();
      expect(restored).toMatchObject({
        status: "error",
        error: CLAUDE_RESTARTED_MID_TURN_MESSAGE,
        interruption: "restart",
        // The request the restart cut short, not whichever one asks next.
        interruptedRequestId: "cut-short",
      });

      // A second restart before anything continued it still reports it.
      forgetInMemory(restored.id);
      expect(await materializePersistedSession()).toMatchObject({
        status: "error",
        interruption: "restart",
      });

      const continued = getSession(restored.id)!;
      const prompt = sendPrompt(continued.id, "continue", { requestId: "continuation" });
      const call = await nextQueryCall();
      // The continuation is the turn now; nothing explains a failure any more.
      expect(continued.status).toBe("running");
      expect(continued.interruption).toBeUndefined();
      expect(continued.interruptedRequestId).toBeUndefined();
      expect(continued.error).toBeUndefined();
      // Still marked while it runs: a restart now cuts the continuation short.
      const mark = await storedMark("present", 2_000, bridgeInstanceIdForTesting());
      expect(mark?.pid).toBe(process.pid);
      expect(mark?.requestId).toBe("continuation");
      // The observer below proves this process alive by that identity.
      expect(mark?.processStartedAt).toBe(Math.round(performance.timeOrigin));
      if (HAS_PROC) expect(mark?.procStart).toMatch(/^\d+$/);
      // A second bridge has a different instance id and pid, but sees our live
      // process as the owner of this continuation.
      const observer = Bun.spawn(
        [
          process.execPath,
          "--eval",
          `
        import { restoredTurnInterruption } from ${JSON.stringify(new URL("./session-manager-turn-interruption.ts", import.meta.url).pathname)};
        process.stdout.write(JSON.stringify(restoredTurnInterruption(${JSON.stringify({ turnInFlight: mark })})));
      `,
        ],
        // Detail off: with it on, the exit flush writes a debug batch after the answer.
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, ORKESTRATOR_BRIDGE_DEBUG: "0" } },
      );
      const observed = await new Response(observer.stdout).json();
      expect(await observer.exited).toBe(0);
      expect(observed).toEqual({ status: "idle" });

      call.push({ type: "result", subtype: "success", result: "done" });
      call.finish();
      await prompt;
      await storedMark("absent");
    });
  });

  test("the startup catalogue restores an owed continuation from its mark", async () => {
    await withTemporaryClaudeHome("claude-turn-catalogue-", async () => {
      await leaveMarkFromDeadBridge();
      mockSdkListSessions.mockResolvedValue([
        {
          sessionId: PERSISTED_SDK_ID,
          summary: "Interrupted continuation",
          lastModified: Date.now(),
        },
      ]);
      await reconcilePersistedSessions();
      const restored = Array.from(sessions.values()).find(
        (session) => session.sdkSessionId === PERSISTED_SDK_ID,
      )!;
      expect(restored).toMatchObject({
        status: "error",
        interruption: "restart",
        turnInFlightMarked: true,
      });
      expect(restored.persistedMessagesLoaded).toBe(false);
    });
  });

  test("blames a dead predecessor that had this process's pid", async () => {
    await withTemporaryClaudeHome("claude-turn-restored-pid-", async () => {
      // Pids repeat across container restarts; the instance id tells them apart.
      await leaveMarkFromDeadBridge(process.pid);
      const restored = await materializePersistedSession();
      expect(restored).toMatchObject({
        status: "error",
        interruption: "restart",
      });
      // A mark from a bridge that predates request ids names none.
      expect(restored.interruptedRequestId).toBeUndefined();
    });
  });

  test("leaves a turn another live bridge is running alone", async () => {
    await withTemporaryClaudeHome("claude-turn-restored-live-", async () => {
      // Several environments' bridges can share one Claude home.
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        turnInFlight: { bridgeInstanceId: "another-bridge", pid: process.ppid, startedAt: 1 },
      });
      const restored = await materializePersistedSession();
      expect(restored.status).toBe("idle");
      expect(restored.interruption).toBeUndefined();
      expect(restored.error).toBeUndefined();
    });
  });

  test.skipIf(!HAS_PROC && !HAS_PS)(
    "blames a dead predecessor whose pid now belongs to another live process",
    async () => {
      await withTemporaryClaudeHome("claude-turn-restored-reused-", async () => {
        const reused = spawnLiveOwner();
        await updateSessionPreferences(PERSISTED_SDK_ID, {
          turnInFlight: {
            bridgeInstanceId: "a-bridge-that-died",
            pid: reused.pid,
            startedAt: 1,
            ...recordedIdentity(reused),
            ...(HAS_PROC ? { procStart: "1" } : {}),
            processStartedAt: reused.startedAt - 3_600_000,
          },
        });
        const restored = await materializePersistedSession();
        expect(restored).toMatchObject({ status: "error", interruption: "restart" });
      });
    },
  );

  test.skipIf(!HAS_PROC && !HAS_PS)(
    "leaves a turn alone when the live writer still has its recorded identity",
    async () => {
      await withTemporaryClaudeHome("claude-turn-restored-identity-", async () => {
        const writer = spawnLiveOwner();
        await updateSessionPreferences(PERSISTED_SDK_ID, {
          turnInFlight: {
            bridgeInstanceId: "another-bridge",
            pid: writer.pid,
            startedAt: 1,
            ...recordedIdentity(writer),
          },
        });
        const restored = await materializePersistedSession();
        expect(restored.status).toBe("idle");
        expect(restored.interruption).toBeUndefined();
      });
    },
  );

  test("leaves this process's own mark alone after the session left memory", async () => {
    await withTemporaryClaudeHome("claude-turn-restored-self-", async () => {
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        turnInFlight: {
          bridgeInstanceId: bridgeInstanceIdForTesting(),
          pid: process.pid,
          startedAt: 1,
        },
      });
      const restored = await materializePersistedSession();
      expect(restored.status).toBe("idle");
      expect(restored.interruption).toBeUndefined();
    });
  });

  test("drops only a malformed request id from an otherwise valid mark", async () => {
    await withTemporaryClaudeHome("claude-turn-restored-bad-request-", async () => {
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        turnInFlight: {
          bridgeInstanceId: "a-bridge-that-died",
          pid: await deadPid(),
          startedAt: 1,
          requestId: "x".repeat(201),
        },
      });
      const restored = await materializePersistedSession();
      expect(restored.interruption).toBe("restart");
      expect(restored.interruptedRequestId).toBeUndefined();
    });
  });

  test("ignores a malformed mark without distrusting the rest of the file", async () => {
    await withTemporaryClaudeHome("claude-turn-restored-bad-", async () => {
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        planMode: false,
        turnInFlight: { bridgeInstanceId: "", pid: -1, startedAt: 0 },
      });
      const restored = await materializePersistedSession();
      expect(restored.status).toBe("idle");
      // An unreadable file fails closed to plan mode; this one stays readable.
      expect(restored.planMode).toBe(false);
      expect(restored.dispatchJournalUnavailable).toBeUndefined();
    });
  });
});

/**
 * The provider refusing a turn, as Claude Code reports it. A refused login also
 * re-reads the account through a query of its own, which a test starting
 * another turn would take for that turn's.
 */
async function refuseTurn(
  sessionId: string,
  requestId: string,
  error = "server_error",
): Promise<void> {
  const prompt = sendPrompt(sessionId, "work", { requestId });
  const call = await nextQueryCall();
  const text = "The provider's words";
  call.push({
    type: "assistant",
    uuid: `refusal-${requestId}`,
    parent_tool_use_id: null,
    error,
    message: {
      id: `msg-${requestId}`,
      role: "assistant",
      model: "<synthetic>",
      content: [{ type: "text", text }],
    },
  });
  call.push({ type: "result", subtype: "success", is_error: true, result: text });
  call.finish();
  await expect(prompt).rejects.toThrow();
}

/** The failure writes are fire-and-forget too. */
async function storedFailure(
  expected: "present" | "absent",
): Promise<ClaudeTurnFailureRecord | undefined> {
  const deadline = Date.now() + 2_000;
  while (true) {
    const failure = (await readSessionPreferences(PERSISTED_SDK_ID))?.turnFailure;
    if ((failure !== undefined) === (expected === "present")) return failure;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting for the failure to be ${expected}`);
    await Bun.sleep(10);
  }
}

function failureAt(at: number, error = "Claude ended the turn on an API error.") {
  return {
    error,
    failedTurn: { id: "refused", occurredAt: new Date(at).toISOString() },
    failureReason: "authentication",
  } satisfies ClaudeTurnFailureRecord;
}

/** A prompt as the rollout records it; older emitters left the timestamp out. */
function rolloutPrompt(uuid: string, at?: number): SdkSessionMessage {
  return {
    type: "user",
    uuid,
    session_id: PERSISTED_SDK_ID,
    message: { role: "user", content: [{ type: "text", text: `prompt ${uuid}` }] },
    parent_tool_use_id: null,
    ...(at === undefined ? {} : { timestamp: new Date(at).toISOString() }),
  };
}

/** A new bridge process opening the tab: restored from disk, then hydrated. */
async function rehydrate(rollout: SdkSessionMessage[]) {
  forgetInMemory(`session-${PERSISTED_SDK_ID}`);
  mockSdkGetSessionMessages.mockResolvedValue(rollout);
  const state = await materializePersistedSession();
  await hydratePersistedSessionMessages(state.id);
  return state;
}

describe("restoring a session whose last turn failed", () => {
  afterEach(() => setBeforeOwnedFilePublishForTesting(null));

  // A container's bridge outlives the backend, reports the refusal, and is
  // replaced once the restarted backend opens the tab (ork-1207).
  test("a replaced bridge reports the failure as the one that saw it did", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-", async () => {
      const state = await materializePersistedSession();
      await refuseTurn(state.id, "refused", "authentication_failed");
      const { status, error, failedTurn, failureReason } = getSession(state.id)!;
      expect(status).toBe("error");
      expect(failureReason).toBe("authentication");
      await storedFailure("present");
      // The same write cleared the mark: the turn ended, nothing cut it short.
      expect((await readSessionPreferences(PERSISTED_SDK_ID))?.turnInFlight).toBeUndefined();

      forgetInMemory(state.id);
      const restored = await materializePersistedSession();
      expect(restored).not.toBe(state);
      expect(restored).toMatchObject({ status, error, failedTurn, failureReason });
      expect(restored.interruption).toBeUndefined();
    });
  });

  test("the next turn clears it for good", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-next-", async () => {
      const state = await materializePersistedSession();
      await refuseTurn(state.id, "refused");
      await storedFailure("present");
      forgetInMemory(state.id);
      const restored = await materializePersistedSession();

      const prompt = sendPrompt(restored.id, "again", { requestId: "answered" });
      const call = await nextQueryCall();
      await storedFailure("absent");
      expect(await storedMark("present")).toMatchObject({ requestId: "answered" });
      call.push({ type: "result", subtype: "success", result: "done" });
      call.finish();
      await prompt;
      await storedMark("absent");

      forgetInMemory(restored.id);
      const reopened = await materializePersistedSession();
      expect(reopened.status).toBe("idle");
      expect(reopened.error).toBeUndefined();
    });
  });

  test("a tab close clears it", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-close-", async () => {
      const state = await materializePersistedSession();
      await refuseTurn(state.id, "refused");
      await storedFailure("present");
      await expect(closeSessionRetainingHistory(state.id)).resolves.toBe("closed");
      await storedFailure("absent");
      expect((await materializePersistedSession()).status).toBe("idle");
    });
  });

  test("a tab reopened right after its close does not see the old error", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-reopen-", async () => {
      const state = await materializePersistedSession();
      await refuseTurn(state.id, "refused");
      await storedFailure("present");
      setBeforeOwnedFilePublishForTesting(() => Bun.sleep(30));
      await expect(closeSessionRetainingHistory(state.id)).resolves.toBe("closed");
      // Not polled for: the answer to the close already means it is gone.
      expect((await materializePersistedSession()).status).toBe("idle");
    });
  });

  test("closing a tab this bridge never loaded clears only its error", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-unloaded-", async () => {
      const mark = { bridgeInstanceId: "another-bridge", pid: process.ppid, startedAt: 1 };
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        planMode: true,
        dispatchedRequestIds: ["kept"],
        turnInFlight: mark,
        turnFailure: failureAt(Date.now() - 60_000),
      });
      const bridgeId = `session-${PERSISTED_SDK_ID}`;
      expect(sessions.has(bridgeId)).toBe(false);
      await expect(closeSessionRetainingHistory(bridgeId)).resolves.toBe("missing");
      expect(sessions.has(bridgeId)).toBe(false);
      expect(await readSessionPreferences(PERSISTED_SDK_ID)).toEqual({
        planMode: true,
        dispatchedRequestIds: ["kept"],
        turnInFlight: mark,
      });
      expect((await materializePersistedSession()).status).toBe("idle");
    });
  });

  test("only a later prompt the provider dated drops it on hydration", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-superseded-", async () => {
      const failedAt = Date.now() - 60_000;
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: failureAt(failedAt) });
      // An undated record gets a display time near now; it proves nothing.
      const before = [rolloutPrompt("undated"), rolloutPrompt("refused", failedAt - 5_000)];
      const kept = await rehydrate(before);
      expect(kept.messages).toHaveLength(2);
      expect(kept).toMatchObject({ status: "error", failureReason: "authentication" });
      await settleSessionPreferenceWritesForTesting();
      expect(await storedFailure("present")).toEqual(failureAt(failedAt));

      const dropped = await rehydrate([...before, rolloutPrompt("later", failedAt + 5_000)]);
      expect(dropped.status).toBe("idle");
      expect(dropped.error).toBeUndefined();
      expect(dropped.failureReason).toBeUndefined();
      await storedFailure("absent");
    });
  });

  test("a /steer answered here is no later prompt", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-steer-", async () => {
      const failedAt = Date.now() - 60_000;
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: failureAt(failedAt) });
      const state = await rehydrate([]);
      expect(await answerIdleSteerPrompt(state, "/steer go on", "steer-request")).toBeTruthy();

      const reloaded = await rehydrate([rolloutPrompt("refused", failedAt - 5_000)]);
      expect(reloaded.messages.map((message) => message.content)).toContain("/steer go on");
      expect(reloaded.status).toBe("error");
      await settleSessionPreferenceWritesForTesting();
      await storedFailure("present");

      expect((await rehydrate([rolloutPrompt("later", failedAt + 5_000)])).status).toBe("idle");
    });
  });

  test("a failure without a prompt of its own is dropped by its own time", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-unowned-", async () => {
      const failedAt = Date.now() - 60_000;
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        turnFailure: { error: "CLI broke", failedAt: new Date(failedAt).toISOString() },
      });
      const kept = await rehydrate([rolloutPrompt("before", failedAt - 5_000)]);
      expect(kept).toMatchObject({ status: "error", error: "CLI broke" });
      expect((await rehydrate([rolloutPrompt("later", failedAt + 5_000)])).status).toBe("idle");
      await storedFailure("absent");
    });
  });

  test("a prompt typed in a terminal drops it; what the CLI writes itself does not", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-terminal-", async () => {
      const failedAt = Date.now() - 60_000;
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: failureAt(failedAt) });
      const after = (content: string, extra = {}): SdkSessionMessage => ({
        ...rolloutPrompt("later", failedAt + 5_000),
        message: { role: "user", content },
        ...extra,
      });
      for (const record of [
        after("<command-name>/login</command-name>"),
        after("<local-command-stdout>Login successful</local-command-stdout>"),
        after("This session is being continued.", { isCompactSummary: true }),
        after("asked by the main agent", { parent_tool_use_id: "toolu_1" }),
      ]) {
        expect((await rehydrate([record])).status).toBe("error");
      }
      await settleSessionPreferenceWritesForTesting();
      await storedFailure("present");

      expect((await rehydrate([after("go on")])).status).toBe("idle");
      await storedFailure("absent");
    });
  });

  test("a newer failure another bridge stored is shown, not deleted", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-newer-", async () => {
      const older = failureAt(Date.now() - 60_000, "older");
      const newer = failureAt(Date.now() - 20_000, "newer");
      const between = rolloutPrompt("newer", Date.now() - 40_000);
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: older });
      const state = await materializePersistedSession();
      expect(state.error).toBe("older");
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: newer });
      mockSdkGetSessionMessages.mockResolvedValue([between]);
      await hydratePersistedSessionMessages(state.id);
      expect(state).toMatchObject({ status: "error", error: "newer" });
      await settleSessionPreferenceWritesForTesting();
      expect(await storedFailure("present")).toEqual(newer);
    });
  });

  test("dropping an old failure keeps one stored after the transcript was read", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-raced-", async () => {
      const older = failureAt(Date.now() - 60_000, "older");
      const newer = failureAt(Date.now() - 20_000, "newer");
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: older });
      const state = await materializePersistedSession();
      await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure: newer });
      reconcileRestoredTurnFailure(state, {
        lastPromptAt: Date.now() - 40_000,
        turnFailure: older,
      });
      expect(state.status).toBe("idle");
      await settleSessionPreferenceWritesForTesting();
      expect(await storedFailure("present")).toEqual(newer);

      forgetInMemory(state.id);
      expect((await materializePersistedSession()).error).toBe("newer");
    });
  });

  test("a turn that still owes a continuation stores its mark, not a failure", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-owed-", async () => {
      const state = await materializePersistedSession();
      Object.assign(state, { status: "error", ...failureAt(Date.now()) });
      state.retainedContinuationRequestIds = new Set(["owed"]);
      syncTurnInFlightMark(state);
      await storedMark("present");
      await storedFailure("absent");

      state.retainedContinuationRequestIds = undefined;
      syncTurnInFlightMark(state);
      await storedFailure("present");
      await storedMark("absent");
    });
  });

  test("a failure left beside a mark does not outlive the turn that continues it", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-both-", async () => {
      await leaveMarkFromDeadBridge();
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        turnFailure: failureAt(Date.now() - 60_000),
      });
      const restored = await materializePersistedSession();
      expect(restored).toMatchObject({ status: "error", interruption: "restart" });

      const prompt = sendPrompt(restored.id, "continue", { requestId: "continuation" });
      const call = await nextQueryCall();
      call.push({ type: "result", subtype: "success", result: "done" });
      call.finish();
      await prompt;
      await settleSessionPreferenceWritesForTesting();
      await storedFailure("absent");

      forgetInMemory(restored.id);
      const reopened = await materializePersistedSession();
      expect(reopened.status).toBe("idle");
      expect(reopened.error).toBeUndefined();
    });
  });

  test("ignores a malformed failure and keeps only the fields it can trust", async () => {
    await withTemporaryClaudeHome("claude-turn-failure-bad-", async () => {
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        planMode: false,
        turnFailure: { error: "" },
      });
      const ignored = await materializePersistedSession();
      expect(ignored.status).toBe("idle");
      expect(ignored.planMode).toBe(false);

      forgetInMemory(ignored.id);
      await updateSessionPreferences(PERSISTED_SDK_ID, {
        turnFailure: {
          error: "x".repeat(MAX_STORED_TURN_ERROR_CHARS + 1),
          failedTurn: { id: "refused", occurredAt: "not a time" },
          failureReason: "made-up" as "authentication",
        },
      });
      const restored = await materializePersistedSession();
      expect(restored.status).toBe("error");
      expect(restored.error).toHaveLength(MAX_STORED_TURN_ERROR_CHARS);
      expect(restored.failedTurn).toBeUndefined();
      expect(restored.failureReason).toBeUndefined();
    });
  });
});

describe("a Claude Code process killed under the turn", () => {
  test("is reported as a restart interruption and keeps the mark", async () => {
    await withTemporaryClaudeHome("claude-turn-killed-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "work", { requestId: "killed-turn" });
      const call = await nextQueryCall();
      await storedMark("present");

      call.fail(killedBySignal("SIGKILL"));
      await expect(prompt).rejects.toThrow(/SIGKILL/);
      const failed = getSession(state.id)!;
      expect(failed).toMatchObject({
        status: "error",
        error: claudeProcessKilledMessage("SIGKILL"),
        interruption: "restart",
        interruptedRequestId: "killed-turn",
      });
      await waitFor(() => failed.claudeRuntime === undefined);
      // A bridge restart before the continuation still reports it.
      expect(await storedMark("present")).toBeDefined();
    });
  });

  test("a structured turn records the same notice as its provider failure", async () => {
    await withTemporaryClaudeHome("claude-turn-killed-structured-", async () => {
      const state = await materializePersistedSession();
      const prompt = sendPrompt(state.id, "report", {
        requestId: "killed-structured",
        outputSchema: { type: "object", properties: {} },
      });
      const call = await nextQueryCall();
      call.fail(killedBySignal("SIGTERM"));
      await expect(prompt).rejects.toThrow(/SIGTERM/);
      const failed = getSession(state.id)!;
      expect(failed.interruption).toBe("restart");
      expect(failed.structuredOutput).toMatchObject({
        ok: false,
        error: { message: claudeProcessKilledMessage("SIGTERM") },
      });
    });
  });
});

describe("killedClaudeProcessSignal", () => {
  test("reads only the SDK's signal class", () => {
    expect(killedClaudeProcessSignal(killedBySignal("SIGKILL"))).toBe("SIGKILL");
    // An unexpected signal value is not echoed into the notice.
    expect(
      killedClaudeProcessSignal(
        Object.assign(new Error("x"), { errorClass: "process_killed_by_signal", signal: "<b>" }),
      ),
    ).toBe("a signal");
    expect(
      killedClaudeProcessSignal(
        Object.assign(new Error("x"), { errorClass: "process_exited_nonzero", exitCode: 1 }),
      ),
    ).toBeUndefined();
    // The message alone is not evidence: only the SDK's classification is.
    expect(
      killedClaudeProcessSignal(new Error("Claude Code process terminated by signal SIGKILL")),
    ).toBeUndefined();
    expect(killedClaudeProcessSignal(undefined)).toBeUndefined();
  });
});

test("continuation debt sets the mark and stopping the wait clears it", async () => {
  await withTemporaryClaudeHome("claude-continuation-mark-", async () => {
    const state = await materializePersistedSession();
    const { turn } = createPromptTurnForTesting(state, { requestId: "owed-continuation" });
    turn.queryIteratorControl = {} as NonNullable<typeof turn.queryIteratorControl>;
    state.status = "idle";
    const { waitForContinuationAfterNotification, stopWaitingForContinuation } =
      await import("./session-manager-prompt-turn-lifecycle.js");
    waitForContinuationAfterNotification(turn);
    expect(state.retainedContinuationRequestIds?.has("owed-continuation")).toBe(true);
    expect(await storedMark("present")).toBeDefined();
    stopWaitingForContinuation(turn);
    await storedMark("absent");
    expect(state.retainedContinuationRequestIds).toBeUndefined();
    expect(turn.awaitingContinuation).toBe(false);
  });
});

test.each(["completed", "stopped", "killed"] as const)(
  "a background continuation keeps its mark until %s",
  async (outcome) => {
    await withTemporaryClaudeHome("claude-background-mark-", async () => {
      setClaudeRuntimeIdleTimingForTesting({ idleMs: 60_000 });
      const { session, call, firstPrompt } = await releaseWithBackgroundWork(
        "background marker",
        "agent-bg",
        { requestId: "background-request" },
      );
      session.sdkSessionId = PERSISTED_SDK_ID;
      expect(session.status).toBe("idle");
      await storedMark("absent");
      call.push({
        type: "system",
        subtype: "task_notification",
        task_id: "agent-bg",
        tool_use_id: "agent-call",
        status: "completed",
      });
      await waitFor(() => session.claudeRuntime!.latestTurn.isAwaitingContinuation());
      await storedMark("present");
      if (outcome === "killed") {
        // There is no foreground abort owner; the notification still owes an
        // answer and must survive signal death and another bridge restart.
        expect(session.abortController).toBeUndefined();
        call.fail(killedBySignal("SIGKILL"));
        await firstPrompt.catch(() => {});
        await waitFor(() => session.claudeRuntime === undefined);
        expect(session).toMatchObject({
          status: "error",
          interruption: "restart",
          interruptedRequestId: "background-request",
        });
        expect(await storedMark("present")).toMatchObject({ requestId: "background-request" });
      } else if (outcome === "stopped") {
        expect(abortSession(session.id)).toBe(true);
        await firstPrompt;
        await storedMark("absent");
        expect(session.interruption).toBeUndefined();
      } else {
        call.push({
          type: "assistant",
          parent_tool_use_id: null,
          message: {
            id: "msg-background-resumed",
            model: "claude-sonnet-4-6",
            content: [{ type: "text", text: "Done." }],
          },
        });
        await waitFor(() => session.status === "running");
        call.push({ type: "result", subtype: "success" });
        await firstPrompt;
        await storedMark("absent");
        expect(session.retainedContinuationRequestIds).toBeUndefined();
        call.finish();
      }
    });
  },
);

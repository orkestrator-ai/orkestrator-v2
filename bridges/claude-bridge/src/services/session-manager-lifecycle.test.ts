import { describe, expect, mock, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_DISPATCHED_REQUEST_IDS,
  setPreferenceLockTimeoutForTesting,
  settleSessionPreferenceWritesForTesting,
} from "./session-preferences.js";
import { spawnLiveOwner, stopLiveOwners } from "./process-identity-test-harness.js";
import {
  abortSession,
  captureEvents,
  claimPromptDispatch,
  claudeSessionPreferencesDir,
  clearPromptSuggestion,
  createOrRecoverSession,
  createSession,
  deleteSession,
  getLastIdleTranscriptSweep,
  getPromptDispatchState,
  dispatchJournalProvesAbsent,
  persistedDispatchStatus,
  restoredDispatchClaimLost,
  getSession,
  getSessionInitData,
  getSessionMessages,
  listSessions,
  materializePersistedSession,
  mockQuery,
  mockSdkGetSessionInfo,
  nextQueryCall,
  PERSISTED_SDK_ID,
  readSessionPreferences,
  sdkIdForClientKey,
  sdkSessionInfo,
  sendPrompt,
  sessionIdForClientKey,
  releaseTemporaryClaudeHome,
  setClaudeHomeForTesting,
  setSessionPreferences,
  updateSessionPreferences,
  track,
  waitFor,
  withTemporaryClaudeHome,
  withWorkspaceCwd,
  blockClaudeConfigDir,
} from "./session-manager-test-harness.js";
import type { SdkSessionInfo } from "./session-manager-test-harness.js";

// ---------------------------------------------------------------------------
// Pure session-state CRUD
// ---------------------------------------------------------------------------

describe("session lifecycle", () => {
  test("reports no idle transcript sweep before the first sweep runs", () => {
    expect(getLastIdleTranscriptSweep()).toBeUndefined();
  });

  test("reports no init data for missing or uninitialized sessions", () => {
    const session = createSession("not initialized");
    track(session.id);

    expect(getSessionInitData(session.id)).toBeUndefined();
    expect(getSessionInitData("session-missing")).toBeUndefined();
  });

  test("createSession produces a session with the expected shape and emits session.updated", () => {
    const { events, stop } = captureEvents();
    try {
      const session = createSession("My title");
      track(session.id);

      expect(session.id).toMatch(/^session-/);
      expect(session.title).toBe("My title");
      expect(session.status).toBe("idle");
      expect(session.messages).toEqual([]);
      expect(session.createdAt).toBeInstanceOf(Date);

      const updated = events.find(
        (e) => e.type === "session.updated" && e.sessionId === session.id,
      );
      expect(updated).toBeDefined();
      expect((updated?.data as { status?: string })?.status).toBe("idle");
    } finally {
      stop();
    }
  });

  test("createSession assigns a default title when none is provided", () => {
    const session = createSession();
    track(session.id);
    expect(session.title).toMatch(/^Session /);
  });

  test("createSession reuses one session for the same client key", () => {
    const first = createSession("First title", "env-env-1:startup-agent");
    const second = createSession("Second title", "env-env-1:startup-agent");
    track(first.id);

    expect(first.id).toMatch(/^session-client-/);
    expect(second).toBe(first);
    expect(second.title).toBe("First title");
    expect(listSessions().filter((session) => session.id === first.id)).toHaveLength(1);
  });

  test("recovers a client-key session onto the same SDK rollout after restart", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-client-session-restart-"));
    setClaudeHomeForTesting(directory);
    const clientSessionKey = "env-env-1:startup-agent";
    const first = createSession("Startup agent", clientSessionKey);
    track(first.id);
    try {
      const sdkSessionId = sessionIdForClientKey(clientSessionKey)
        ?.slice("session-client-".length)
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
      expect(sdkSessionId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
      );
      if (!sdkSessionId) throw new Error("client session key did not produce an SDK id");

      const firstPrompt = sendPrompt(first.id, "Inspect the workspace");
      const firstCall = await nextQueryCall();
      expect(firstCall.options.sessionId).toBe(sdkSessionId);
      expect(firstCall.options.resume).toBeUndefined();
      firstCall.push({
        type: "system",
        subtype: "init",
        session_id: sdkSessionId,
        mcp_servers: [],
        plugins: [],
        slash_commands: [],
      });
      firstCall.push({ type: "result", subtype: "success" });
      firstCall.finish();
      await firstPrompt;

      expect(await readSessionPreferences(sdkSessionId)).toMatchObject({
        clientSessionBridgeId: first.id,
      });

      // Simulate the in-memory registry disappearing while the SDK rollout and
      // bridge-owned preference file survive.
      expect(deleteSession(first.id)).toBe(true);
      mockSdkGetSessionInfo.mockImplementation(async (id) =>
        id === sdkSessionId
          ? sdkSessionInfo({
              sessionId: sdkSessionId,
              customTitle: "Recovered startup agent",
            })
          : undefined,
      );

      const recovered = await createOrRecoverSession("Ignored retry title", clientSessionKey);
      expect(recovered).toMatchObject({
        id: first.id,
        sdkSessionId,
        title: "Recovered startup agent",
      });

      const followUp = sendPrompt(recovered.id, "Continue the work");
      const followUpCall = await nextQueryCall();
      expect(followUpCall.options.resume).toBe(sdkSessionId);
      expect(followUpCall.options.sessionId).toBeUndefined();
      followUpCall.push({ type: "result", subtype: "success" });
      followUpCall.finish();
      await followUp;
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("sessionIdForClientKey refuses keys that cannot carry a stable identity", () => {
    // A refused key falls back to a random session id: the caller loses
    // recovery rather than deriving an id from something unusable.
    expect(sessionIdForClientKey(undefined)).toBeUndefined();
    expect(sessionIdForClientKey(42 as unknown as string)).toBeUndefined();
    expect(sessionIdForClientKey("")).toBeUndefined();
    expect(sessionIdForClientKey("  \t\n  ")).toBeUndefined();
    expect(sessionIdForClientKey("x".repeat(513))).toBeUndefined();

    // The boundary length is accepted, and its payload must still be a valid v4
    // UUID or the SDK id could not be recovered from the bridge id.
    expect(sessionIdForClientKey("x".repeat(512))).toMatch(/^session-client-[0-9a-f]{32}$/);
    expect(sdkIdForClientKey("x".repeat(512))).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });

  test("createOrRecoverSession creates an unkeyed session without consulting the SDK", async () => {
    const session = await createOrRecoverSession("Untracked");
    track(session.id);

    expect(session.id).toMatch(
      /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(session.title).toBe("Untracked");
    // With no client key there is no durable identity to point-read.
    expect(mockSdkGetSessionInfo).not.toHaveBeenCalled();
  });

  test("createOrRecoverSession creates the stable id on a first launch", async () => {
    await withTemporaryClaudeHome("claude-first-launch-", async () => {
      const clientSessionKey = "env-env-1:startup-agent";
      // Nothing on disk yet — the ordinary first launch of a startup agent.
      mockSdkGetSessionInfo.mockImplementation(async () => undefined);

      const session = await createOrRecoverSession("Startup agent", clientSessionKey);
      track(session.id);

      expect(session.id).toBe(sessionIdForClientKey(clientSessionKey));
      expect(session.title).toBe("Startup agent");
      expect(session.status).toBe("idle");
      // No rollout, so no durable identity yet and nothing to persist under it.
      expect(session.sdkSessionId).toBeUndefined();
      expect(await readSessionPreferences(sdkIdForClientKey(clientSessionKey))).toBeUndefined();

      // A retried launch must join the same conversation, not mint a second.
      expect(await createOrRecoverSession("Ignored retry title", clientSessionKey)).toBe(session);
      expect(listSessions().filter((entry) => entry.id === session.id)).toHaveLength(1);
    });
  });

  test("createOrRecoverSession converges concurrent callers on one session state", async () => {
    await withTemporaryClaudeHome("claude-concurrent-recover-", async () => {
      const clientSessionKey = "env-env-1:startup-agent";
      const alias = track(sessionIdForClientKey(clientSessionKey)!);
      const sdkSessionId = sdkIdForClientKey(clientSessionKey);
      let releaseInfo: ((info: SdkSessionInfo) => void) | undefined;
      mockSdkGetSessionInfo.mockImplementation(
        async () =>
          new Promise<SdkSessionInfo>((resolve) => {
            releaseInfo = resolve;
          }),
      );

      // Two tabs mounting at once, or a launch retried before the first read
      // returned. A second SessionState here is the duplicate session tab.
      const first = createOrRecoverSession("First", clientSessionKey);
      const second = createOrRecoverSession("Second", clientSessionKey);
      await waitFor(() => releaseInfo !== undefined);
      releaseInfo!(
        sdkSessionInfo({
          sessionId: sdkSessionId,
          customTitle: "From disk",
        }),
      );

      const [a, b] = await Promise.all([first, second]);
      expect(a).toBe(b);
      expect(a.id).toBe(alias);
      expect(getSession(alias)).toBe(a);
      expect(mockSdkGetSessionInfo).toHaveBeenCalledTimes(1);
      expect(listSessions().filter((entry) => entry.sdkSessionId === sdkSessionId)).toHaveLength(1);
    });
  });

  test("persists no metadata for a session with neither plan mode nor a client key", async () => {
    await withTemporaryClaudeHome("claude-metadata-noop-", async () => {
      const session = createSession("no durable metadata");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);

      const promptPromise = sendPrompt(session.id, "go");
      const call = await nextQueryCall();
      call.push({
        type: "system",
        subtype: "init",
        session_id: sdkSessionId,
        mcp_servers: [],
        plugins: [],
        slash_commands: [],
      });
      call.push({ type: "result", subtype: "success" });
      call.finish();
      await promptPromise;

      expect(session.sdkSessionId).toBe(sdkSessionId);
      await settleSessionPreferenceWritesForTesting();
      // The turn's restart marker is written and cleared asynchronously.
      // Once those writes settle there are no durable preferences to read.
      expect(await readSessionPreferences(sdkSessionId)).toBeUndefined();
    });
  });

  test("fails a client-key turn whose alias cannot be journaled, with no plan mode set", async () => {
    await withTemporaryClaudeHome("claude-alias-refused-", async (directory) => {
      const clientSessionKey = "env-env-1:startup-agent";
      const sdkSessionId = sdkIdForClientKey(clientSessionKey);
      const session = createSession("Startup agent", clientSessionKey);
      track(session.id);
      const preferencesDirectory = join(directory, ".claude", "orkestrator", "session-preferences");
      await mkdir(preferencesDirectory, { recursive: true });
      await writeFile(join(preferencesDirectory, `${sdkSessionId}.json`), "{", "utf-8");

      const promptPromise = sendPrompt(session.id, "Inspect the workspace");
      const call = await nextQueryCall();
      call.push({
        type: "system",
        subtype: "init",
        session_id: sdkSessionId,
        mcp_servers: [],
        plugins: [],
        slash_commands: [],
      });
      call.finish();

      // Intent: the alias is written for every client-key session, not only for
      // one that has already toggled plan mode, so this refusal is reachable
      // with `planMode` still undefined. Failing the turn is deliberate —
      // continuing would drop the alias and the next reconcile would adopt this
      // rollout a second time under `session-<uuid>`.
      await expect(promptPromise).rejects.toThrow(
        "refusing to overwrite the durable prompt journal",
      );
      expect(session.status).toBe("error");
      expect(session.planMode).toBeUndefined();
    });
  });

  test("getSession and listSessions return registered sessions", () => {
    const a = createSession("alpha");
    const b = createSession("beta");
    track(a.id);
    track(b.id);

    expect(getSession(a.id)?.title).toBe("alpha");
    expect(getSession("session-does-not-exist")).toBeUndefined();

    const ids = listSessions().map((s) => s.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
  });

  test("setSessionPreferences rejects an unknown session", async () => {
    await expect(
      setSessionPreferences("session-does-not-exist", { planMode: true }),
    ).rejects.toMatchObject({
      code: "not_found",
      message: "Session not found",
    });
  });

  test("deleteSession removes the session and returns true; subsequent deletes return false", () => {
    const session = createSession("doomed");
    expect(deleteSession(session.id)).toBe(true);
    expect(getSession(session.id)).toBeUndefined();
    expect(deleteSession(session.id)).toBe(false);
  });

  test("abortSession returns false when nothing is running", () => {
    const session = createSession("idle-session");
    track(session.id);
    expect(abortSession(session.id)).toBe(false);
  });

  test("getSessionMessages returns [] for a fresh session and [] for unknown", () => {
    const session = createSession("empty");
    track(session.id);
    expect(getSessionMessages(session.id)).toEqual([]);
    expect(getSessionMessages("session-missing")).toEqual([]);
  });

  test("clears prompt suggestions authoritatively and emits the removal", () => {
    const session = createSession("suggestion");
    track(session.id);
    session.promptSuggestion = "Try the next step";
    const { events, stop } = captureEvents();
    try {
      expect(clearPromptSuggestion(session.id)).toBe(true);
      expect(session.promptSuggestion).toBeUndefined();
      const removalEvent = {
        type: "session.updated",
        sessionId: session.id,
        data: { promptSuggestion: null },
      } as const;
      expect(events).toContainEqual(removalEvent);
      expect(clearPromptSuggestion(session.id)).toBe(true);
      expect(
        events.filter(
          (event) =>
            event.type === removalEvent.type &&
            event.sessionId === removalEvent.sessionId &&
            (event.data as { promptSuggestion?: string | null }).promptSuggestion === null,
        ),
      ).toHaveLength(1);
      expect(clearPromptSuggestion("session-missing")).toBe(false);
    } finally {
      stop();
    }
  });

  test("durably deduplicates stable prompt request ids", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-journal-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);
      let promptTask: Promise<void> | undefined;

      expect(
        await claimPromptDispatch(session.id, "initial-prompt:env-1:tab-1", () => {
          promptTask = sendPrompt(session.id, "Launch once", {
            requestId: "initial-prompt:env-1:tab-1",
          });
          return promptTask;
        }),
      ).toBe("claimed");
      expect(
        await claimPromptDispatch(session.id, "initial-prompt:env-1:tab-1", async () => {
          throw new Error("duplicate dispatch must not start");
        }),
      ).toBe("duplicate");
      expect(await readSessionPreferences(sdkSessionId)).toMatchObject({
        dispatchedRequestIds: ["initial-prompt:env-1:tab-1"],
      });

      const call = await nextQueryCall();
      call.push({ type: "result", subtype: "success" });
      call.finish();
      await promptTask;
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("claimPromptDispatch reports an unknown session without starting work", async () => {
    const dispatch = mock(async () => {});

    await expect(
      claimPromptDispatch("session-does-not-exist", "request-missing", dispatch),
    ).resolves.toBe("not-found");
    expect(dispatch).not.toHaveBeenCalled();
  });

  test.each([
    {
      name: "deleting",
      prepare: (session: ReturnType<typeof createSession>) => {
        session.deleting = true;
      },
      message: "Session is being closed",
    },
    {
      name: "running",
      prepare: (session: ReturnType<typeof createSession>) => {
        session.status = "running";
        session.structuredOutputRequestId = "different-request";
      },
      message: "Session is already processing a prompt",
    },
    {
      name: "rewinding files",
      prepare: (session: ReturnType<typeof createSession>) => {
        session.rewindInProgress = true;
      },
      message: "Session is restoring files from a checkpoint",
    },
  ])(
    "claimPromptDispatch rejects a $name session before persisting",
    async ({ prepare, message }) => {
      await withTemporaryClaudeHome("claude-dispatch-guard-", async () => {
        const session = createSession("guarded dispatch");
        track(session.id);
        prepare(session);
        const dispatch = mock(async () => {});

        await expect(
          claimPromptDispatch(session.id, "request-guarded", dispatch),
        ).rejects.toMatchObject({ code: "conflict", message });
        expect(dispatch).not.toHaveBeenCalled();
        expect(session.dispatchedRequestIds?.has("request-guarded")).not.toBe(true);
        expect(await readSessionPreferences(session.id.slice("session-".length))).toBeUndefined();
      });
    },
  );

  test("reserves a stable-id turn before its durable claim yields", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-race-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      let promptTask: Promise<void> | undefined;

      const claim = claimPromptDispatch(session.id, "initial-prompt:env-1:tab-race", () => {
        promptTask = sendPrompt(session.id, "Launch once", {
          requestId: "initial-prompt:env-1:tab-race",
        });
        return promptTask;
      });

      expect(getSession(session.id)?.status).toBe("running");
      await expect(sendPrompt(session.id, "Competing prompt")).rejects.toThrow(
        "already processing",
      );
      await expect(claim).resolves.toBe("claimed");

      const call = await nextQueryCall();
      call.push({ type: "result", subtype: "success" });
      call.finish();
      await promptTask;
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("same-id concurrent claims join the deferred durable outcome", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-join-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      let releasePersistence: (() => void) | undefined;
      const persistenceGate = new Promise<void>((resolve) => {
        releasePersistence = resolve;
      });
      const firstDispatch = mock(async () => {});
      const duplicateDispatch = mock(async () => {});

      const first = claimPromptDispatch(
        session.id,
        "initial-prompt:env-1:tab-join",
        firstDispatch,
        { beforePersistence: () => persistenceGate },
      );
      expect(session.status).toBe("running");
      expect(typeof session.turnStartedAt).toBe("string");
      const duplicate = claimPromptDispatch(
        session.id,
        "initial-prompt:env-1:tab-join",
        duplicateDispatch,
      );
      let duplicateSettled = false;
      void duplicate.then(
        () => {
          duplicateSettled = true;
        },
        () => {
          duplicateSettled = true;
        },
      );

      await Promise.resolve();
      expect(duplicateSettled).toBe(false);
      expect(firstDispatch).not.toHaveBeenCalled();
      expect(duplicateDispatch).not.toHaveBeenCalled();

      releasePersistence!();
      await expect(first).resolves.toBe("claimed");
      await expect(duplicate).resolves.toBe("duplicate");
      expect(firstDispatch).toHaveBeenCalledTimes(1);
      expect(duplicateDispatch).not.toHaveBeenCalled();
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("same-id concurrent claims share a deferred persistence failure", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-join-failure-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      await blockClaudeConfigDir(directory);
      let releasePersistence: (() => void) | undefined;
      const persistenceGate = new Promise<void>((resolve) => {
        releasePersistence = resolve;
      });
      const firstDispatch = mock(async () => {});
      const duplicateDispatch = mock(async () => {});

      const first = claimPromptDispatch(
        session.id,
        "initial-prompt:env-1:tab-join-failure",
        firstDispatch,
        { beforePersistence: () => persistenceGate },
      );
      const duplicate = claimPromptDispatch(
        session.id,
        "initial-prompt:env-1:tab-join-failure",
        duplicateDispatch,
      );

      releasePersistence!();
      const [firstResult, duplicateResult] = await Promise.allSettled([first, duplicate]);
      expect(firstResult.status).toBe("rejected");
      expect(duplicateResult.status).toBe("rejected");
      expect(firstDispatch).not.toHaveBeenCalled();
      expect(duplicateDispatch).not.toHaveBeenCalled();
      expect(session.turnStartedAt).toBeUndefined();
      expect(session.status).toBe("idle");
      expect(session.dispatchedRequestIds?.has("initial-prompt:env-1:tab-join-failure")).toBe(
        false,
      );
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("a complete journal proves an unclaimed id absent until the bound drops an id", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-complete-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("review");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);
      const started = () => ({ started: Promise.resolve(), completion: Promise.resolve() });
      expect(session.dispatchJournalComplete).toBe(true);
      expect(dispatchJournalProvesAbsent(session, "first")).toBe(true);

      await expect(claimPromptDispatch(session.id, "first", started)).resolves.toBe("claimed");
      session.status = "idle";
      // Written to disk before the turn could start, with the marker beside it.
      expect(await readSessionPreferences(sdkSessionId)).toEqual({
        dispatchedRequestIds: ["first"],
        dispatchJournalComplete: true,
      });
      expect(dispatchJournalProvesAbsent(session, "first")).toBe(false);
      expect(dispatchJournalProvesAbsent(session, "never-sent")).toBe(true);

      for (let index = 1; index < MAX_DISPATCHED_REQUEST_IDS; index += 1) {
        await claimPromptDispatch(session.id, `later-${index}`, started);
        session.status = "idle";
      }
      expect(session.dispatchJournalComplete).toBe(true);
      // The 65th claim forgets "first": nothing missing is provable any more.
      await claimPromptDispatch(session.id, "overflow", started);
      session.status = "idle";
      expect(session.dispatchedRequestIds?.has("first")).toBe(false);
      expect(session.dispatchJournalComplete).toBe(false);
      expect(dispatchJournalProvesAbsent(session, "first")).toBe(false);
      expect(dispatchJournalProvesAbsent(session, "never-sent")).toBe(false);
      const persisted = await readSessionPreferences(sdkSessionId);
      expect(persisted?.dispatchJournalComplete).toBeUndefined();
      expect(persisted?.dispatchedRequestIds).toHaveLength(MAX_DISPATCHED_REQUEST_IDS);
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("a client-key session is complete only with no journal on disk or one marked complete", async () => {
    await withTemporaryClaudeHome("claude-dispatch-stable-", async () => {
      mockSdkGetSessionInfo.mockImplementation(async () => undefined);
      const fresh = await createOrRecoverSession("Reviewer", "env-env-1:reviewer-fresh");
      track(fresh.id);
      expect(fresh.dispatchJournalComplete).toBe(true);

      // A claim an earlier process wrote before its turn left a rollout.
      const unmarkedKey = "env-env-1:reviewer-unmarked";
      await updateSessionPreferences(sdkIdForClientKey(unmarkedKey), {
        dispatchedRequestIds: ["before-restart"],
      });
      const unmarked = await createOrRecoverSession("Reviewer", unmarkedKey);
      track(unmarked.id);
      expect(unmarked.dispatchJournalComplete).toBeUndefined();
      expect(unmarked.restoredDispatchedRequestIds?.has("before-restart")).toBe(true);
      expect(dispatchJournalProvesAbsent(unmarked, "never-sent")).toBe(false);

      const markedKey = "env-env-1:reviewer-marked";
      await updateSessionPreferences(sdkIdForClientKey(markedKey), {
        dispatchedRequestIds: ["before-restart"],
        dispatchJournalComplete: true,
      });
      const marked = await createOrRecoverSession("Reviewer", markedKey);
      track(marked.id);
      expect(marked.dispatchJournalComplete).toBe(true);
      expect(restoredDispatchClaimLost(marked, "before-restart")).toBe(true);
      expect(dispatchJournalProvesAbsent(marked, "before-restart")).toBe(false);
      expect(dispatchJournalProvesAbsent(marked, "never-sent")).toBe(true);
    });
  });

  test("the preferences parse drops the marker when it drops a journal entry", async () => {
    await withTemporaryClaudeHome("claude-dispatch-parse-", async () => {
      const sdkSessionId = "6b1e2c3d-4f50-4a61-8b72-9c8d7e6f5a40";
      const write = (record: unknown) =>
        writeFile(
          join(claudeSessionPreferencesDir(), `${sdkSessionId}.json`),
          JSON.stringify(record),
          "utf-8",
        );
      await mkdir(claudeSessionPreferencesDir(), { recursive: true });
      await write({ dispatchedRequestIds: ["a"], dispatchJournalComplete: true });
      expect((await readSessionPreferences(sdkSessionId))?.dispatchJournalComplete).toBe(true);
      await write({ dispatchedRequestIds: ["a", 7], dispatchJournalComplete: true });
      expect((await readSessionPreferences(sdkSessionId))?.dispatchJournalComplete).toBeUndefined();
      const tooMany = Array.from({ length: MAX_DISPATCHED_REQUEST_IDS + 1 }, (_, i) => `id-${i}`);
      await write({ dispatchedRequestIds: tooMany, dispatchJournalComplete: true });
      expect((await readSessionPreferences(sdkSessionId))?.dispatchJournalComplete).toBeUndefined();
      await write({ dispatchedRequestIds: ["a"], dispatchJournalComplete: "yes" });
      expect((await readSessionPreferences(sdkSessionId))?.dispatchJournalComplete).toBeUndefined();
    });
  });

  test("post-write invalidation removes the request id from the durable journal", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-invalidate-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);
      let releasePersistence: (() => void) | undefined;
      const persistenceGate = new Promise<void>((resolve) => {
        releasePersistence = resolve;
      });
      const dispatch = mock(async () => {});

      const claim = claimPromptDispatch(
        session.id,
        "initial-prompt:env-1:tab-invalidate",
        dispatch,
        { beforePersistence: () => persistenceGate },
      );
      expect(deleteSession(session.id)).toBe(true);

      releasePersistence!();
      await expect(claim).rejects.toMatchObject({ code: "conflict" });
      expect(dispatch).not.toHaveBeenCalled();
      expect(await readSessionPreferences(sdkSessionId)).toEqual({ dispatchJournalComplete: true });
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("rolls back the turn reservation when request-id persistence fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-failure-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      await blockClaudeConfigDir(directory);

      await expect(
        claimPromptDispatch(session.id, "initial-prompt:env-1:tab-failure", async () => {}),
      ).rejects.toBeTruthy();

      expect(getSession(session.id)?.status).toBe("idle");
      expect(getSession(session.id)?.turnStartedAt).toBeUndefined();
      expect(
        getSession(session.id)?.dispatchedRequestIds?.has("initial-prompt:env-1:tab-failure"),
      ).toBe(false);
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("admits a prompt after recovering a leftover preference lock", async () => {
    await withTemporaryClaudeHome("claude-dispatch-lock-recovery-", async () => {
      const session = createSession("launch");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);
      const requestId = "recovered-lock";
      const preferencesPath = join(claudeSessionPreferencesDir(), `${sdkSessionId}.json`);
      await updateSessionPreferences(sdkSessionId, {
        planMode: true,
      });
      await writeFile(
        `${preferencesPath}.lock`,
        JSON.stringify({ token: "leftover", pid: process.pid, instance: "dead-predecessor" }),
      );
      setPreferenceLockTimeoutForTesting(1_000);
      const dispatch = mock(() => {
        // Persistence must finish before the prompt is admitted.
        const started = readFile(preferencesPath, "utf8").then((raw) => {
          expect(JSON.parse(raw)).toMatchObject({
            planMode: true,
            dispatchedRequestIds: [requestId],
          });
        });
        return { started, completion: Promise.resolve() };
      });
      try {
        expect(await claimPromptDispatch(session.id, requestId, dispatch)).toBe("claimed");
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(session.dispatchedRequestIds?.has(requestId)).toBe(true);
        expect(await readdir(claudeSessionPreferencesDir())).toEqual([`${sdkSessionId}.json`]);
        expect(await claimPromptDispatch(session.id, requestId, dispatch)).toBe("duplicate");
        expect(dispatch).toHaveBeenCalledTimes(1);
      } finally {
        setPreferenceLockTimeoutForTesting(null);
      }
    });
  });

  test("refuses definitely when a live owner keeps the preference lock through the claim", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-lock-busy-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);
      await mkdir(claudeSessionPreferencesDir(), { recursive: true });
      const owner = spawnLiveOwner();
      await writeFile(
        join(claudeSessionPreferencesDir(), `${sdkSessionId}.json.lock`),
        JSON.stringify({ token: "live-owner", pid: owner.pid }),
      );
      setPreferenceLockTimeoutForTesting(50);
      let dispatched = false;

      await expect(
        claimPromptDispatch(session.id, "busy-lock", () => {
          dispatched = true;
          return { started: Promise.resolve(), completion: Promise.resolve() };
        }),
      ).rejects.toMatchObject({ code: "unavailable" });

      expect(dispatched).toBe(false);
      expect(getSession(session.id)?.status).toBe("idle");
      expect(getSession(session.id)?.dispatchedRequestIds?.has("busy-lock")).toBe(false);
      expect(await readSessionPreferences(sdkSessionId)).toBeUndefined();
    } finally {
      setPreferenceLockTimeoutForTesting(null);
      await stopLiveOwners();
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("rolls back the durable claim when dispatch cannot start", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-start-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      session.status = "error";
      session.turnStartedAt = "2026-01-01T00:00:00.000Z";
      const sdkSessionId = session.id.slice("session-".length);

      await expect(
        claimPromptDispatch(session.id, "initial-prompt:env-1:tab-start", () => {
          throw new Error("dispatch refused");
        }),
      ).rejects.toThrow("dispatch refused");

      expect(session.status).toBe("error");
      expect(session.turnStartedAt).toBe("2026-01-01T00:00:00.000Z");
      expect(session.dispatchedRequestIds?.has("initial-prompt:env-1:tab-start")).toBe(false);
      expect(await readSessionPreferences(sdkSessionId)).toEqual({ dispatchJournalComplete: true });
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("rolls back when prompt preparation fails before the SDK query starts", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-dispatch-prequery-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("launch");
      track(session.id);
      const sdkSessionId = session.id.slice("session-".length);
      const requestId = "initial-prompt:env-1:tab-prequery";
      const missingImage = join(directory, "missing.png");

      const claim = withWorkspaceCwd(directory, () =>
        claimPromptDispatch(session.id, requestId, () => {
          let resolveStarted: (() => void) | undefined;
          let rejectStarted: ((error: unknown) => void) | undefined;
          const started = new Promise<void>((resolve, reject) => {
            resolveStarted = resolve;
            rejectStarted = reject;
          });
          const completion = sendPrompt(
            session.id,
            "Describe this image",
            {
              requestId,
              attachments: [{ type: "image", path: missingImage }],
            },
            { onQueryStarted: () => resolveStarted?.() },
          );
          void completion.catch((error) => rejectStarted?.(error));
          return { started, completion };
        }),
      );

      await expect(claim).rejects.toMatchObject({
        name: "ClaudeAttachmentError",
        code: "attachment_read_failed",
      });
      expect(mockQuery).not.toHaveBeenCalled();
      expect(session.status).toBe("idle");
      expect(session.turnStartedAt).toBeUndefined();
      expect(session.dispatchedRequestIds?.has(requestId)).toBe(false);
      expect(await readSessionPreferences(sdkSessionId)).toEqual({ dispatchJournalComplete: true });
      expect(getPromptDispatchState(session.id, requestId)).toBe("new");
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test.each(["succeeded", "failed"] as const)(
    "a prompt refused before the SDK query leaves a last turn that %s as it was",
    async (outcome) => {
      await withTemporaryClaudeHome("claude-dispatch-outcome-", async (directory) => {
        const turnFailure = {
          error: "The last turn's error",
          failedTurn: { id: "last-turn", occurredAt: "2026-01-01T00:00:00.000Z" },
          failureReason: "authentication" as const,
        };
        if (outcome === "failed") await updateSessionPreferences(PERSISTED_SDK_ID, { turnFailure });
        const lastTurn =
          outcome === "failed" ? { status: "error", ...turnFailure } : { status: "idle" };
        const session = await materializePersistedSession();
        expect(session).toMatchObject(lastTurn);

        const claim = withWorkspaceCwd(directory, () =>
          claimPromptDispatch(session.id, "refused-before-query", () => {
            const { promise: started, resolve, reject } = Promise.withResolvers<void>();
            const completion = sendPrompt(
              session.id,
              "Describe this image",
              {
                requestId: "refused-before-query",
                attachments: [{ type: "image", path: join(directory, "missing.png") }],
              },
              { onQueryStarted: () => resolve() },
            );
            void completion.catch(reject);
            return { started, completion };
          }),
        );
        await expect(claim).rejects.toMatchObject({ code: "attachment_read_failed" });
        expect(mockQuery).not.toHaveBeenCalled();
        expect(session).toMatchObject(lastTurn);
        expect(session.error).toBe(outcome === "failed" ? turnFailure.error : undefined);

        await settleSessionPreferenceWritesForTesting();
        deleteSession(session.id);
        const reopened = await materializePersistedSession();
        expect(reopened).not.toBe(session);
        expect(reopened).toMatchObject(lastTurn);
        expect(reopened.error).toBe(outcome === "failed" ? turnFailure.error : undefined);
      });
    },
  );

  test("acknowledges explicit plan mode only after it is durable", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-plan-mode-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("plan");
      track(session.id);
      const { events, stop } = captureEvents();
      try {
        const updated = await setSessionPreferences(session.id, {
          planMode: true,
        });
        expect(updated.planMode).toBe(true);
      } finally {
        stop();
      }

      expect(await readSessionPreferences(session.id.slice("session-".length))).toEqual({
        planMode: true,
      });
      expect(events).toContainEqual({
        type: "session.updated",
        sessionId: session.id,
        data: { planMode: true },
      });
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("keeps the previous plan mode authoritative when persistence fails", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-plan-failure-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("plan");
      track(session.id);
      session.planMode = false;
      await blockClaudeConfigDir(directory);
      const { events, stop } = captureEvents();
      try {
        await expect(setSessionPreferences(session.id, { planMode: true })).rejects.toBeTruthy();
      } finally {
        stop();
      }

      expect(session.planMode).toBe(false);
      expect(events).not.toContainEqual({
        type: "session.updated",
        sessionId: session.id,
        data: { planMode: true },
      });
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("restores a claimed turn when plan-mode persistence fails before SDK startup", async () => {
    const directory = await mkdtemp(join(tmpdir(), "claude-plan-startup-failure-"));
    setClaudeHomeForTesting(directory);
    try {
      const session = createSession("plan startup");
      track(session.id);
      const requestId = "initial-prompt:env-1:plan-startup-failure";

      const claim = claimPromptDispatch(session.id, requestId, () => {
        const completion = (async () => {
          await rm(join(directory, ".claude"), {
            recursive: true,
            force: true,
          });
          await writeFile(join(directory, ".claude"), "not a directory", "utf-8");
          await sendPrompt(session.id, "Plan this", {
            permissionMode: "plan",
            requestId,
          });
        })();
        return { started: completion, completion };
      });

      await expect(claim).rejects.toBeTruthy();
      expect(mockQuery).not.toHaveBeenCalled();
      expect(session.status).toBe("idle");
      expect(session.turnStartedAt).toBeUndefined();
      expect(session.abortController).toBeUndefined();
      expect(session.persistedMessagesLoaded).toBeUndefined();
      expect(session.dispatchedRequestIds?.has(requestId)).toBe(false);
      expect(getPromptDispatchState(session.id, requestId)).toBe("new");
    } finally {
      await releaseTemporaryClaudeHome(directory);
    }
  });

  test("recognises a restored claim without an outcome, but not a local /steer reply", () => {
    const restored = {
      restoredDispatchedRequestIds: new Set(["before-restart", "steer-1"]),
      localTranscript: [
        {
          id: "idle-steer:steer-1",
          role: "user" as const,
          content: "/steer",
          parts: [],
          createdAt: new Date(0).toISOString(),
        },
      ],
    };
    expect(restoredDispatchClaimLost(restored, "before-restart")).toBe(true);
    expect(restoredDispatchClaimLost(restored, "steer-1")).toBe(false);
    expect(restoredDispatchClaimLost(restored, "never-seen")).toBe(false);
    expect(restoredDispatchClaimLost(undefined, "before-restart")).toBe(false);
  });

  test("reads an unregistered session's durable journal without registering it", async () => {
    await withTemporaryClaudeHome("claude-dispatch-lost-", async () => {
      const sdkSessionId = "4f9d7a52-1c3b-4e8a-9f60-2b7d1e0c5a91";
      const bridgeId = `session-${sdkSessionId}`;
      await updateSessionPreferences(sdkSessionId, {
        dispatchedRequestIds: ["before-restart", "steer-1"],
        localTranscript: [
          {
            id: "idle-steer:steer-1",
            role: "user",
            content: "/steer",
            createdAt: new Date(0).toISOString(),
          },
        ],
      });

      expect(await persistedDispatchStatus(bridgeId, "before-restart")).toBe("lost");
      expect(await persistedDispatchStatus(bridgeId, "steer-1")).toBe("unknown");
      // Written by a bridge that did not mark its journal complete.
      expect(await persistedDispatchStatus(bridgeId, "never-seen")).toBe("unknown");
      // No journal at all, and an id no bridge session can map to a rollout.
      expect(
        await persistedDispatchStatus(
          "session-00000000-0000-4000-8000-000000000000",
          "before-restart",
        ),
      ).toBe("unknown");
      expect(await persistedDispatchStatus("not a session id", "before-restart")).toBe("unknown");
      // Read-only: answering registers nothing.
      expect(getSession(bridgeId)).toBeUndefined();

      // A complete journal proves a missing id never arrived, and only that.
      await updateSessionPreferences(sdkSessionId, { dispatchJournalComplete: true });
      expect(await persistedDispatchStatus(bridgeId, "never-seen")).toBe("absent");
      expect(await persistedDispatchStatus(bridgeId, "before-restart")).toBe("lost");
      expect(await persistedDispatchStatus(bridgeId, "steer-1")).toBe("unknown");
      expect(getSession(bridgeId)).toBeUndefined();

      // An unreadable journal is not evidence of anything.
      await writeFile(join(claudeSessionPreferencesDir(), `${sdkSessionId}.json`), "{", "utf-8");
      expect(await persistedDispatchStatus(bridgeId, "before-restart")).toBe("unknown");
      expect(await persistedDispatchStatus(bridgeId, "never-seen")).toBe("unknown");
    });
  });
});

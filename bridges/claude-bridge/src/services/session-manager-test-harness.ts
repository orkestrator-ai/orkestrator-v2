/**
 * Shared fixture harness for the `session-manager-*.test.ts` suites.
 *
 * These eight suites were one file until the 2026-08-16 test split, and each
 * carried an identical ~890-line preamble. Keeping eight copies in sync is
 * exactly what CLAUDE.md > "Bun `mock.module()` Rules" warns against, so the
 * preamble lives here and the suites import what they need.
 *
 * Import order matters: `./session-manager-test-mocks.js` comes first so its
 * `mock.module` installs run before `./session-manager.js` is evaluated below.
 * This module also registers the suite-wide `afterEach`/`afterAll` hooks and
 * owns the temporary Claude home. It is named `.ts`, not `.test.ts`, so the
 * runner does not collect it as a suite.
 *
 * This assumes `bun test --parallel` (which implies `--isolate`), the mode
 * the testing guide mandates: each test file gets a fresh module registry, so this
 * module is evaluated once per file exactly as the duplicated preambles were.
 *
 * A non-isolated run (`bun test a.test.ts b.test.ts` without `--isolate` or
 * `--parallel`) is not supported, and neither is `--rerun-each` (Bun 1.4.4
 * re-runs a file without re-isolating it, even with `--isolate`). Bun then
 * evaluates this module once for the whole process: its hooks attach to the
 * first file (or pass) only, and that `afterAll` restores the real `node:fs`,
 * `node:fs/promises` and `node:child_process`, so a later file's
 * `mockReadFile`/`mockExecFile` stubs reach nothing and its tests see the real
 * SDK manifest or CLI in under a millisecond (flake 0014). Add `--isolate` to
 * an ad hoc multi-file run, and repeat a file with a shell loop instead.
 */
import {
  PERSISTED_SDK_ID,
  childProcessSnapshot,
  fsPromisesSnapshot,
  fsSnapshot,
  installSdkModuleMock,
  mcpConfigSnapshot,
  mockExecFile,
  mockExistsSync,
  mockGetMcpRuntimeConfig,
  mockGetMcpServerNames,
  mockGetMcpServersForSdk,
  mockGetPluginsForSdk,
  mockQuery,
  mockReadFile,
  mockSdkGetSessionInfo,
  mockSpawn,
  nextQueryCall,
  originalExecFile,
  originalExistsSync,
  originalReadFile,
  originalSpawn,
  pendingCalls,
  pluginConfigSnapshot,
  queryControlOverrides,
  queryWaiters,
  resetSdkSessionStoreMocks,
} from "./session-manager-test-mocks.js";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { expect, afterAll, afterEach, jest, mock } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { QueryCall, SdkSessionInfo, SdkSessionMessage } from "./session-manager-test-mocks.js";

// Re-exported so a suite has a single import source for the whole fixture.
export * from "./session-manager-test-mocks.js";

/** A metadata probe must leave the SDK's user-input stream pending. */
export async function expectControlOnlyPrompt(call: QueryCall): Promise<void> {
  expect(typeof call.prompt).not.toBe("string");
  const first = (call.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]().next();
  expect(await Promise.race([first.then(() => "message"), Bun.sleep(20).then(() => "none")])).toBe(
    "none",
  );
}

import * as sessionManager from "./session-manager.js";

import { eventEmitter } from "./event-emitter.js";
export { eventEmitter };

import { claudeSessionPreferencesDir, setClaudeHomeForTesting } from "./claude-home.js";
export { claudeSessionPreferencesDir, setClaudeHomeForTesting };

import {
  readSessionPreferences,
  settleSessionPreferenceWritesForTesting,
  updateSessionPreferences,
} from "./session-preferences.js";
export {
  readSessionPreferences,
  settleSessionPreferenceWritesForTesting,
  updateSessionPreferences,
};

/**
 * Replace a temporary Claude home's `.claude` with a file, so every later
 * preference write fails.
 *
 * A prompt records its turn-in-flight mark without waiting, and a queued
 * preference write resolves the home when it runs rather than when it was
 * queued, so `mkdir -p .claude/orkestrator/...` can land here first. Discard
 * whatever it made and write the file again until the file wins. Once it is in
 * place no writer can create the directory, which is the state under test.
 */
export async function blockClaudeConfigDir(home: string): Promise<void> {
  const target = join(home, ".claude");
  for (let attempt = 0; ; attempt += 1) {
    await rm(target, { recursive: true, force: true });
    try {
      await writeFile(target, "not a directory", { encoding: "utf-8", flag: "wx" });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || (code !== "EEXIST" && code !== "EISDIR")) throw error;
    }
  }
}

import { resetClaudeSignInForTesting } from "./claude-sign-in.js";
import { resetClaudeModelCatalogForTesting } from "./claude-model-catalog.js";
import {
  resetTerminalSlashCommandsForTesting,
  terminalSlashCommandWritesForTesting,
} from "./claude-terminal-commands.js";
export { terminalSlashCommandWritesForTesting };
import { setClaudeRuntimeIdleTimingForTesting } from "./session-manager-runtime-idle.js";

export const sessionManagerTestHome = mkdtempSync(join(tmpdir(), "claude-session-manager-home-"));

// Simulated turns must never consult the developer's gh login or capture a
// live GitHub token in SDK options. Restore the exact host values at teardown.
const githubEnvKeys = [
  "ORKESTRATOR_GITHUB_CREDENTIAL_FILE",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GITHUB_PERSONAL_ACCESS_TOKEN",
] as const;
const originalGithubEnv = Object.fromEntries(githubEnvKeys.map((key) => [key, process.env[key]]));
for (const key of githubEnvKeys) delete process.env[key];
process.env.GH_TOKEN = "test-gh-token";

setClaudeHomeForTesting(sessionManagerTestHome);

import type { PromptOptions, SessionState, SSEEvent } from "../types/index.js";
import {
  admitPrompt,
  appendPromptMessage,
  createClaudeTurn,
} from "./session-manager-prompt-admission.js";

export const {
  createSession,
  createOrRecoverSession,
  sessionIdForClientKey,
  getSession,
  peekSession,
  listSessions,
  deleteSession,
  abortSession,
  getSessionMessages,
  sendPrompt,
  answerQuestion,
  dismissQuestion,
  getPendingQuestions,
  respondToPlanApproval,
  getPendingPlanApprovals,
  respondToInteraction,
  getPendingInteractions,
  getSessionActivity,
  resetSessionActivityProbeCacheForTesting,
  getSessionInitData,
  getAvailableModelCatalog,
  getAvailableModels,
  getClaudeRuntimeVersions,
  PLAN_MODE_INSTRUCTIONS,
  refreshClaudeContextUsage,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_STREAM_CONTENT_BLOCK_INDEX,
  reconcilePersistedSessions,
  ensurePersistedSession,
  hydratePersistedSessionMessages,
  evictIdleHydratedTranscripts,
  getLastIdleTranscriptSweep,
  startIdleTranscriptSweep,
  IDLE_TRANSCRIPT_EVICTION_MS,
  MAX_TERMINAL_BACKGROUND_TASKS,
  STRUCTURED_USAGE_REQUEST_TIMEOUT_MS,
  CONTEXT_USAGE_REQUEST_TIMEOUT_MS,
  withControlRequestTimeout,
  closeSessionRetainingHistory,
  renameSessionDurably,
  forkPersistedSession,
  rewindSessionFiles,
  stopBackgroundTask,
  claimPromptDispatch,
  setSessionPreferences,
  clearPromptSuggestion,
  getPromptDispatchState,
  restoredDispatchClaimLost,
  dispatchJournalProvesAbsent,
  persistedDispatchStatus,
  getPromptDispatchRecordCountForTesting,
  seedSettledPromptDispatchForTesting,
  persistSessionMetadata,
} = sessionManager;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Prepare a real turn without starting its SDK query or consuming frames. */
export function createPromptTurnForTesting(session: SessionState, options?: PromptOptions) {
  const admission = admitPrompt(session.id, options);
  if (!admission) throw new Error("Expected prompt admission");
  const { userMessage, sdkTextPrompt } = appendPromptMessage(admission, "Test prompt", options);
  const turn = createClaudeTurn(admission, {
    options,
    userMessage,
    transcriptHydrationFailed: false,
  });
  return { turn, sdkTextPrompt };
}

export function captureEvents(): { events: SSEEvent[]; stop: () => void } {
  const events: SSEEvent[] = [];
  const unsubscribe = eventEmitter.subscribe((e) => events.push(e));
  return { events, stop: unsubscribe };
}

const WAIT_FOR_STEP_MS = 5;
/** Set while {@link fakeTimers} runs: Bun fakes timers without replacing the globals. */
let fakeTimersActive = false;

/**
 * Polls `predicate` every 5 ms for up to `timeoutMs`. Inside
 * {@link fakeTimers} each step lets pending work run and then advances the
 * fake clock by 5 ms instead of waiting, with the same budget in fake time.
 */
export async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
  if (fakeTimersActive) {
    for (let elapsed = 0; elapsed < timeoutMs; elapsed += WAIT_FOR_STEP_MS) {
      if (predicate()) return;
      // `setImmediate` stays real under Bun's fake timers.
      await new Promise((resolve) => setImmediate(resolve));
      jest.advanceTimersByTime(WAIT_FOR_STEP_MS);
    }
    throw new Error("Timed out waiting for condition");
  }
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, WAIT_FOR_STEP_MS));
  }
  throw new Error("Timed out waiting for condition");
}

/**
 * Puts timers on a fake clock that only {@link waitFor} moves, until the
 * returned handle is disposed (`using _timers = fakeTimers()`), so a wait on the
 * 100 ms stream coalescing window costs no wall-clock time. `Date` reads the
 * same clock (starting at the real time), so it only moves with the timers;
 * {@link withControlledNewDate} replaces `Date` outright and still works inside.
 */
export function fakeTimers(): { [Symbol.dispose](): void } {
  jest.useFakeTimers();
  fakeTimersActive = true;
  return {
    [Symbol.dispose]() {
      fakeTimersActive = false;
      jest.useRealTimers();
    },
  };
}

export async function withControlledNewDate<T>(
  initialTime: string,
  run: (setTime: (time: string) => void) => Promise<T>,
): Promise<T> {
  const RealDate = globalThis.Date;
  let currentTime = RealDate.parse(initialTime);
  const ControlledDate = new Proxy(RealDate, {
    construct(target, args, newTarget) {
      return Reflect.construct(target, args.length > 0 ? args : [currentTime], newTarget);
    },
  });
  globalThis.Date = ControlledDate;
  try {
    return await run((time) => {
      currentTime = RealDate.parse(time);
    });
  } finally {
    globalThis.Date = RealDate;
  }
}

/**
 * The SDK id a client key's stable bridge alias decodes back to.
 *
 * The bridge recovers this from the alias itself instead of persisting a global
 * lookup table, so the tests have to derive it the same way.
 */
export function sdkIdForClientKey(clientSessionKey: string): string {
  const alias = sessionIdForClientKey(clientSessionKey);
  if (!alias) throw new Error("client session key did not produce a bridge id");
  return alias
    .slice("session-client-".length)
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

/**
 * Run `body` against a private Claude home, restoring the suite-wide one after.
 *
 * Durable preference files are keyed by SDK session id, so tests that write them
 * must not share a home: a leftover alias or journal entry would decide what a
 * later test's reconcile adopts.
 */
export async function withTemporaryClaudeHome<T>(
  prefix: string,
  body: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  setClaudeHomeForTesting(directory);
  try {
    return await body(directory);
  } finally {
    await releaseTemporaryClaudeHome(directory);
  }
}

/**
 * Restore the suite-wide Claude home, then remove a private one.
 *
 * A preference write resolves its path when it is queued, and a turn queues
 * some without waiting (the turn-in-flight mark), so one can still be running
 * against `directory` when the test's body returns. Removing the directory
 * first lets that write re-create it under `TMPDIR` (#1339). Wait for every
 * queued Claude-home write before the removal.
 */
export async function releaseTemporaryClaudeHome(directory: string): Promise<void> {
  setClaudeHomeForTesting(sessionManagerTestHome);
  await settleSessionPreferenceWritesForTesting();
  await terminalSlashCommandWritesForTesting();
  await rm(directory, { recursive: true, force: true });
}

export const createdSessionIds: string[] = [];

export function track(id: string): string {
  createdSessionIds.push(id);
  return id;
}

const defaultMcpRuntimeConfig = mockGetMcpRuntimeConfig.getMockImplementation()!;

afterEach(async () => {
  // A test that timed out inside `fakeTimers()` never disposed it; the next
  // test must not inherit a clock nothing advances.
  if (fakeTimersActive) {
    fakeTimersActive = false;
    jest.useRealTimers();
  }
  setClaudeHomeForTesting(sessionManagerTestHome);
  // Clean up any sessions/abortable work the test created.
  for (const id of createdSessionIds.splice(0)) {
    deleteSession(id);
  }
  pendingCalls.length = 0;
  queryWaiters.length = 0;
  mockQuery.mockClear();
  mockExistsSync.mockReset();
  mockExistsSync.mockImplementation((path) => originalExistsSync(path));
  mockReadFile.mockReset();
  mockReadFile.mockImplementation(originalReadFile);
  mockExecFile.mockReset();
  mockExecFile.mockImplementation(originalExecFile);
  mockSpawn.mockReset();
  mockSpawn.mockImplementation(originalSpawn);
  mockGetMcpRuntimeConfig.mockReset();
  mockGetMcpRuntimeConfig.mockImplementation(defaultMcpRuntimeConfig);
  mockGetMcpServersForSdk.mockReset();
  mockGetMcpServersForSdk.mockImplementation(async () => ({}));
  mockGetMcpServerNames.mockReset();
  mockGetMcpServerNames.mockImplementation(async () => new Set<string>());
  mockGetPluginsForSdk.mockReset();
  mockGetPluginsForSdk.mockImplementation(async () => []);
  resetSdkSessionStoreMocks();
  // The probe memo is keyed by SDK session id and outlives a test, so without
  // this one test's "this rollout exists" answer could serve another's.
  resetSessionActivityProbeCacheForTesting();
  // The account read is bridge-wide; one test's "no login" must not lock the next.
  resetClaudeSignInForTesting();
  resetClaudeModelCatalogForTesting();
  // Remembered terminal lists are bridge-wide, like the account read.
  resetTerminalSlashCommandsForTesting();
  installSdkModuleMock();
  for (const key of Object.keys(queryControlOverrides)) delete queryControlOverrides[key];
  setClaudeRuntimeIdleTimingForTesting();
  // A preference write the test (or the deletions above) started can finish
  // after the test; the next test's fixture would then find a file it had just
  // removed (flake 0877).
  await settleSessionPreferenceWritesForTesting();
});

afterAll(async () => {
  for (const key of githubEnvKeys) {
    const original = originalGithubEnv[key];
    if (original === undefined) delete process.env[key];
    else process.env[key] = original;
  }
  // Restore the real mcp-config / plugin-config modules so other test files
  // in the same `bun test` run get the real implementations.
  mock.module("./mcp-config.js", () => mcpConfigSnapshot);
  mock.module("./plugin-config.js", () => pluginConfigSnapshot);
  mock.module("node:child_process", () => childProcessSnapshot);
  mock.module("node:fs", () => fsSnapshot);
  mock.module("node:fs/promises", () => fsPromisesSnapshot);
  setClaudeHomeForTesting(null);
  await rm(sessionManagerTestHome, { recursive: true, force: true });
});

export async function readSdkPrompt(call: QueryCall): Promise<unknown> {
  if (typeof call.prompt === "string") return call.prompt;
  const messages: unknown[] = [];
  for await (const message of call.prompt as AsyncIterable<unknown>) {
    messages.push(message);
  }
  return messages;
}

export function createMockChildProcess(options: {
  stdout?: string;
  stderr?: string;
  code?: number | null;
  error?: Error;
  defer?: boolean;
}) {
  const child = new EventEmitter() as EventEmitter & {
    stdout: EventEmitter;
    stderr: EventEmitter;
  };
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();

  const complete = () => {
    if (options.error) {
      child.emit("error", options.error);
      return;
    }
    if (options.stdout) child.stdout.emit("data", Buffer.from(options.stdout));
    if (options.stderr) child.stderr.emit("data", Buffer.from(options.stderr));
    child.emit("close", options.code ?? 0);
  };

  if (!options.defer) queueMicrotask(complete);
  return { child, complete };
}

export async function runPromptWithMessages(
  messages: unknown[],
  options?: Parameters<typeof sendPrompt>[2],
  prompt = "test prompt",
) {
  const session = createSession("Fixed title");
  track(session.id);
  const promptPromise = sendPrompt(session.id, prompt, options);
  const call = await nextQueryCall();
  for (const message of messages) call.push(message);
  call.finish();
  await promptPromise;
  // The prompt settles at its result; the process exits once `finish` lands.
  await waitFor(() => getSession(session.id)?.claudeRuntime === undefined);
  return { session: getSession(session.id)!, call };
}

export async function withWorkspaceCwd<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const previous = process.env.CWD;
  process.env.CWD = cwd;
  try {
    return await run();
  } finally {
    if (previous === undefined) delete process.env.CWD;
    else process.env.CWD = previous;
  }
}

// ---------------------------------------------------------------------------
// Persisted session registry
// ---------------------------------------------------------------------------

export const U1 = "00000000-0000-4000-8000-000000000001";

export const A1 = "00000000-0000-4000-8000-000000000002";

export const TOOL_RESULT_UUID = "00000000-0000-4000-8000-000000000003";

export const A2 = "00000000-0000-4000-8000-000000000004";

export const U2 = "00000000-0000-4000-8000-000000000005";

export const U3 = "00000000-0000-4000-8000-000000000006";

/**
 * A transcript containing the shape that broke ordinal resolution: a
 * `tool_result` arrives as an empty `type:"user"` record, which normalization
 * drops and the persisted list keeps. From that point on the two lists are
 * offset by one and every positional lookup is wrong by a message.
 */
export function transcriptWithToolResult(sessionId = PERSISTED_SDK_ID): SdkSessionMessage[] {
  return [
    {
      type: "user",
      uuid: U1,
      session_id: sessionId,
      message: { role: "user", content: [{ type: "text", text: "first prompt" }] },
      parent_tool_use_id: null,
    },
    {
      type: "assistant",
      uuid: A1,
      session_id: sessionId,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_1", name: "Read", input: { file_path: "/a" } }],
      },
      parent_tool_use_id: null,
    },
    {
      type: "user",
      uuid: TOOL_RESULT_UUID,
      session_id: sessionId,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "file body" }],
      },
      parent_tool_use_id: null,
    },
    {
      type: "assistant",
      uuid: A2,
      session_id: sessionId,
      message: { role: "assistant", content: [{ type: "text", text: "all done" }] },
      parent_tool_use_id: null,
    },
    {
      type: "user",
      uuid: U2,
      session_id: sessionId,
      message: { role: "user", content: [{ type: "text", text: "second prompt" }] },
      parent_tool_use_id: null,
    },
  ];
}

export function sdkSessionInfo(overrides: Partial<SdkSessionInfo> = {}): SdkSessionInfo {
  return {
    sessionId: PERSISTED_SDK_ID,
    summary: "Persisted session",
    lastModified: Date.parse("2026-07-01T00:00:00.000Z"),
    createdAt: Date.parse("2026-06-01T00:00:00.000Z"),
    ...overrides,
  };
}

export async function materializePersistedSession(
  overrides: Partial<SdkSessionInfo> = {},
): Promise<ReturnType<typeof getSession> & object> {
  const info = sdkSessionInfo(overrides);
  mockSdkGetSessionInfo.mockImplementation(async () => info);
  const bridgeId = `session-${info.sessionId}`;
  track(bridgeId);
  const state = await ensurePersistedSession(bridgeId);
  if (!state) throw new Error("expected the session to materialize");
  return state;
}

// ---------------------------------------------------------------------------
// Background tasks
// ---------------------------------------------------------------------------

/**
 * Drive a turn, assert while its stream is still live, then close it.
 *
 * `running` is an intra-turn fact. The turn's `for await` is the only consumer
 * of the SDK iterator, and by the time it is done with it the provider process
 * is gone — so the bridge settles whatever was still live rather than leaving a
 * snapshot that can never change again. These tests are about the reducer, so
 * they observe it before that happens, and then assert the settling too.
 */
export async function inspectDuringTurn(
  messages: unknown[],
  ready: (session: NonNullable<ReturnType<typeof getSession>>) => boolean,
): Promise<{
  session: NonNullable<ReturnType<typeof getSession>>;
  finish: () => Promise<void>;
}> {
  const created = createSession("Fixed title");
  track(created.id);
  const promptPromise = sendPrompt(created.id, "test prompt");
  const call = await nextQueryCall();
  for (const message of messages) call.push(message);
  const session = getSession(created.id)!;
  await waitFor(() => ready(session));
  return {
    session,
    finish: async () => {
      call.finish();
      await promptPromise;
    },
  };
}

export async function releaseWithBackgroundWork(
  name: string,
  taskId = "agent-bg",
  options?: Parameters<typeof sendPrompt>[2],
  policy?: ReturnType<typeof createSession>["executionPolicy"],
) {
  const session = createSession(name);
  session.executionPolicy = policy;
  track(session.id);
  const firstPrompt = sendPrompt(session.id, "delegate", options);
  const call = await nextQueryCall();
  const input = (call.prompt as AsyncIterable<SDKUserMessage>)[Symbol.asyncIterator]();
  expect((await input.next()).done).toBe(false);
  call.push({
    type: "assistant",
    message: {
      id: "msg-first",
      model: "claude-sonnet-4-6",
      content: [
        {
          type: "tool_use",
          id: "agent-call",
          name: "Agent",
          input: { description: "Survey", run_in_background: true },
        },
      ],
    },
    parent_tool_use_id: null,
  });
  call.push({
    type: "user",
    message: {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "agent-call", content: "Async agent launched" },
      ],
    },
    parent_tool_use_id: null,
  });
  call.push({
    type: "system",
    subtype: "task_started",
    task_id: taskId,
    tool_use_id: "agent-call",
    description: "Survey",
  });
  call.push({ type: "result", subtype: "success" });
  await waitFor(() => session.status === "idle");
  expect(session.claudeRuntime?.state).toBe("open");
  return { session, call, input, firstPrompt };
}

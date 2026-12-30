/**
 * Shared fixture harness for the `app-server-runtime-*.test.ts` suites,
 * split out of `app-server-runtime.test.ts` on 2026-08-16.
 *
 * All 5 suites in the group need this same preamble. Duplicating it per file
 * left 5 copies to keep in sync, which is what CLAUDE.md > "Bun
 * `mock.module()` Rules" warns against, so it lives here and the suites import
 * what they use.
 *
 * Each suite calls {@link useRuntimeHarness} at its top level, right after its
 * imports. Importing this module registers no hooks: Bun evaluates a module once
 * per process, but a test file again for every `--rerun-each` repeat (and every
 * file of a run without `--isolate`), so hooks registered by the import ran in
 * the first repeat only. Later repeats then shared one Codex home, and read the
 * dispatch journal an earlier repeat had left there.
 *
 * It is named `.ts`, not `.test.ts`, so the runner does not collect it as a
 * suite.
 */
import { afterEach, beforeEach } from "bun:test";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import type { TimeoutTimers } from "@orkestrator/protocol/timers";

import { EventEmitter } from "node:events";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";

import { tmpdir } from "node:os";

import { join } from "node:path";

import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { AppServerRuntime, type RuntimeSseEvent } from "./app-server-runtime.js";

import type { WatchRolloutFile } from "./sessions/refused-cell-tail.js";
import { AppServerEngine } from "./engine/app-server-engine.js";
import type { EngineTurnConfig } from "./engine/types.js";

import type { AppServerSupervisorOptions } from "./app-server/process-supervisor.js";

import { FakeReadable, FakeWritable } from "./app-server/testing/fake-app-server.js";

import type { CommandChangeProbe } from "./sessions/command-changes.js";
import type { CodexChangeEvidence } from "./change-evidence.js";
import type { CapacityRetryPolicy } from "./sessions/capacity-retry.js";

import { setHydrateMessagesFromPersistedSessionGateForTesting } from "./history/rollout.js";
import { CODEX_TOOL_HISTORY_FEATURES_OFF } from "./codex-config.js";

/**
 * Returned by a handler to model a request app-server never answers — the exact
 * shape of an ambiguous dispatch, where the write may have landed but no response
 * ever arrives.
 */
export const NO_RESPONSE = Symbol("no-response");

/**
 * A hang watchdog, not a speed check: a condition a stalled host is slow to
 * reach still passes. Shorter than the 60 s test budget and the 30 s of the
 * suites that set their own, so a hang still fails with the caller's message.
 */
export const WAIT_UNTIL_TIMEOUT_MS = 20_000;

export async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  message: string,
  timeoutMs = WAIT_UNTIL_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

export function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

export async function captureConsoleErrors(
  work: (errors: unknown[][]) => Promise<void>,
): Promise<unknown[][]> {
  const original = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    errors.push(args);
  };
  try {
    await work(errors);
    return errors;
  } finally {
    console.error = original;
  }
}

/** Scripted app-server child, driven by a per-method handler map. */
export class ScriptedChild extends EventEmitter {
  readonly stdin = new FakeWritable();
  readonly stdout = new FakeReadable();
  readonly stderr = { setEncoding() {}, on() {} };
  exitCode: number | null = null;
  signalCode: string | null = null;
  readonly requests: Array<{ method: string; params: Record<string, unknown> }> = [];

  constructor(
    readonly pid: number,
    private readonly handlers: Record<string, (params: Record<string, unknown>) => unknown>,
  ) {
    super();
    const write = this.stdin.write.bind(this.stdin);
    this.stdin.write = (chunk: string, callback?: (error?: Error | null) => void) => {
      const result = write(chunk, callback);
      queueMicrotask(() => this.answer(chunk));
      return result;
    };
  }

  waitForRequest(method: string, occurrence = 1): Promise<void> {
    const countRequests = () => this.requests.filter((request) => request.method === method).length;
    if (countRequests() >= occurrence) return Promise.resolve();
    return new Promise((resolve) => {
      const onRequest = () => {
        if (countRequests() < occurrence) return;
        this.off("request", onRequest);
        resolve();
      };
      this.on("request", onRequest);
    });
  }

  private answer(chunk: string): void {
    let message: { id?: unknown; method?: unknown; params?: unknown };
    try {
      message = JSON.parse(chunk.trim());
    } catch {
      return;
    }
    const method = String(message.method ?? "");
    if (!method) return;
    this.requests.push({ method, params: (message.params ?? {}) as Record<string, unknown> });
    this.emit("request");
    if (message.id === undefined) return;

    const handler = this.handlers[method];
    if (!handler) {
      this.stdout.pushMessage({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32601, message: `unknown ${method}` },
      });
      return;
    }
    const respondWithError = (error: unknown) => {
      this.stdout.pushMessage({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: (error as { rpcCode?: number }).rpcCode ?? -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    };

    try {
      const result = handler((message.params ?? {}) as Record<string, unknown>);
      if (result === NO_RESPONSE) return;
      // A handler may answer late, which is how a test models a slow app-server
      // without stalling the whole read loop.
      if (result instanceof Promise) {
        void result.then((resolved) => {
          if (resolved === NO_RESPONSE) return;
          this.stdout.pushMessage({ jsonrpc: "2.0", id: message.id, result: resolved });
        }, respondWithError);
        return;
      }
      this.stdout.pushMessage({ jsonrpc: "2.0", id: message.id, result });
    } catch (error) {
      respondWithError(error);
    }
  }

  notify(method: string, params: unknown): void {
    this.stdout.pushMessage({ jsonrpc: "2.0", method, params });
  }

  kill(): boolean {
    this.exit(null, "SIGTERM");
    return true;
  }

  exit(code: number | null, signal: string | null = null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.stdout.end();
    this.emit("exit", code, signal);
  }
}

export function threadPayload(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    sessionId: id,
    cwd: "/tmp/ws",
    preview: "preview text",
    source: "appServer",
    parentThreadId: null,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    name: null,
    turns: [],
    ...extra,
  };
}

export const BASE_HANDLERS: Record<string, (params: Record<string, unknown>) => unknown> = {
  "skills/list": () => ({ data: [{ errors: [], skills: [] }] }),
  "config/read": () => ({ config: { features: CODEX_TOOL_HISTORY_FEATURES_OFF } }),
  initialize: () => ({
    userAgent: "orkestrator/0.145.0 (test)",
    codexHome: "/tmp/codex-home",
    platformFamily: "unix",
    platformOs: "macos",
  }),
  "thread/start": () => ({ thread: threadPayload("thread-1") }),
  // Recovery re-subscribes the thread on the replacement child.
  "thread/resume": (params) => ({
    thread: threadPayload(String(params.threadId ?? "thread-1")),
  }),
  "turn/start": () => ({ turn: { id: "turn-1" } }),
  "turn/interrupt": () => ({}),
  "thread/unsubscribe": () => ({}),
  "thread/name/set": () => ({}),
  "thread/list": () => ({ data: [], nextCursor: null }),
  "model/list": () => ({ data: [], nextCursor: null }),
  "thread/read": () => ({ thread: threadPayload("thread-1") }),
};

export interface Harness {
  runtime: AppServerRuntime;
  engine: AppServerEngine;
  events: RuntimeSseEvent[];
  children: ScriptedChild[];
  child: () => ScriptedChild;
  drain: () => Promise<void>;
  waitForEvent: (predicate: (event: RuntimeSseEvent) => boolean) => Promise<RuntimeSseEvent>;
}

export let codexHome = "";

export let previousCodexHome: string | undefined;

export let previousCwd: string | undefined;

/** Runtimes built for the current test, stopped before its `codexHome` goes. */
const runtimes = new Set<AppServerRuntime>();

/**
 * Gives every test of the calling file its own Codex home, and stops the
 * runtimes it built. Call it once, at the top level of the test file.
 */
export function useRuntimeHarness(): void {
  beforeEach(() => {
    codexHome = mkdtempSync(join(tmpdir(), "ork-runtime-"));
    // The rollout parser resolves CODEX_HOME/CWD from the environment. Without
    // this the tests would scan the developer's real ~/.codex — slow, and the
    // results would depend on their local session history.
    previousCodexHome = process.env.CODEX_HOME;
    previousCwd = process.env.CWD;
    process.env.CODEX_HOME = codexHome;
    process.env.CWD = "/tmp/ws";
  });

  afterEach(async () => {
    // Journal and session writes land after the test body returns; stopping the
    // runtime settles them, so none re-creates `codexHome` after its removal.
    await Promise.allSettled(Array.from(runtimes, (runtime) => runtime.stop()));
    runtimes.clear();
    setHydrateMessagesFromPersistedSessionGateForTesting();
    if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previousCodexHome;
    if (previousCwd === undefined) delete process.env.CWD;
    else process.env.CWD = previousCwd;
    if (codexHome) rmSync(codexHome, { recursive: true, force: true });
    codexHome = "";
  });
}

export async function harness(
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {},
  options: {
    now?: () => number;
    threadIdleMs?: number;
    sessionRetentionMs?: number;
    sweepIntervalMs?: number;
    environmentDrainTimeoutMs?: number;
    ambiguousRecoveryTimeoutMs?: number;
    compactionTimeoutMs?: number;
    compactionTimers?: TimeoutTimers;
    /**
     * Timers for Stop's 30 ms escalation (ask again, read history, restart
     * app-server). Defaults to a clock nobody advances: on real time, a host
     * that stalled a test for 60 ms restarted its scripted child underneath it
     * (flakes 10138 and 10642). A test of the escalation itself passes
     * `unrefTimers` or advances its own clock.
     */
    interruptTimers?: TimeoutTimers;
    orderedEventMaxCount?: number;
    orderedEventMaxBytes?: number;
    initialPromptRetryDelayMs?: number;
    subagentProbeIntervalMs?: number;
    capacityRetry?: Partial<CapacityRetryPolicy>;
    capacityRetryRandom?: () => number;
    dispatchJournalMaxRecords?: number;
    dispatchJournalMaxBytes?: number;
    skillRefreshDebounceMs?: number;
    /** Defaults to 0: the fake app-server answers its whole skill list at once. */
    skillColdSettleMs?: number;
    fingerprintEnvironment?: () => string;
    /** Defaults to nothing: a test reads no real runtime environment unless it asks to. */
    refreshEnvironment?: () => Promise<void>;
    /** Uses the production adaptive cadence instead of deterministic immediate publishes. */
    adaptiveCoalesce?: boolean;
    /** Leaves `runtime.start()` to the caller, so startup itself can be observed. */
    deferStart?: boolean;
    commandChangeProbe?: CommandChangeProbe;
    changeEvidence?: CodexChangeEvidence;
    watchRolloutFile?: WatchRolloutFile;
    /** Defaults to "the sandbox can run", whatever host runs the test. */
    readOnlyCommandSandboxOff?: (config: EngineTurnConfig) => string | undefined;
    /** Defaults to writing the rules into this test's own `codexHome`. */
    ensureReadOnlyExecRules?: () => Promise<void>;
    notificationQueueMaxDepth?: number;
    /** Sees every emitted event first, as the bridge's own `emit` does. */
    onEmit?: (event: RuntimeSseEvent) => void;
  } = {},
): Promise<Harness> {
  if (!codexHome) {
    throw new Error("Call useRuntimeHarness() at the top level of this test file first");
  }
  const merged = { ...BASE_HANDLERS, ...handlers };
  const children: ScriptedChild[] = [];
  let index = 0;

  const engine = new AppServerEngine({
    codexPath: "/fake/codex",
    cwd: "/tmp/ws",
    codexHome,
    clientInfo: { name: "orkestrator", title: "Orkestrator", version: "2.4.9" },
    interruptTimeoutMs: 30,
    interruptTimers: options.interruptTimers ?? new ManualClock(),
    toolHistoryVerdict: async () => "clean",
    supervisorOverrides: {
      pidFileEnabled: false,
      shutdownGraceMs: 5,
      backoffScheduleMs: [1],
      refreshEnvironment: options.refreshEnvironment ?? (async () => undefined),
      ...(options.fingerprintEnvironment
        ? { fingerprintEnvironment: options.fingerprintEnvironment }
        : {}),
      ...(options.notificationQueueMaxDepth !== undefined
        ? { notificationQueueMaxDepth: options.notificationQueueMaxDepth }
        : {}),
      spawnProcess: (() => {
        index += 1;
        // The real supervisor's stop path signals `-pid`; a fake pid can never name a real group.
        const child = new ScriptedChild(fakePid(index), merged);
        children.push(child);
        return child;
      }) as unknown as AppServerSupervisorOptions["spawnProcess"],
    },
  });

  const events: RuntimeSseEvent[] = [];
  const eventWaiters = new Set<{
    predicate: (event: RuntimeSseEvent) => boolean;
    resolve: (event: RuntimeSseEvent) => void;
  }>();
  const runtime = new AppServerRuntime({
    engine,
    codexHome,
    cwd: "/tmp/ws",
    emit: (event) => {
      options.onEmit?.(event);
      events.push(event);
      for (const waiter of eventWaiters) {
        if (!waiter.predicate(event)) continue;
        eventWaiters.delete(waiter);
        waiter.resolve(event);
      }
    },
    loadCachedModels: async () => ({
      models: [
        { id: "cached-model", name: "Cached", reasoningEfforts: [], reasoningOptions: [] } as never,
      ],
      source: "cache",
    }),
    // Deltas are published on a cadence; zero keeps most tests deterministic.
    ...(options.adaptiveCoalesce ? {} : { coalesceIntervalMs: 0 }),
    ...(options.now ? { now: options.now } : {}),
    ...(options.threadIdleMs !== undefined ? { threadIdleMs: options.threadIdleMs } : {}),
    ...(options.sessionRetentionMs !== undefined
      ? { sessionRetentionMs: options.sessionRetentionMs }
      : {}),
    // Tests drive the sweep explicitly rather than waiting on a timer.
    sweepIntervalMs: options.sweepIntervalMs ?? 0,
    ...(options.environmentDrainTimeoutMs !== undefined
      ? { environmentDrainTimeoutMs: options.environmentDrainTimeoutMs }
      : {}),
    ...(options.ambiguousRecoveryTimeoutMs !== undefined
      ? { ambiguousRecoveryTimeoutMs: options.ambiguousRecoveryTimeoutMs }
      : {}),
    ...(options.compactionTimeoutMs !== undefined
      ? { compactionTimeoutMs: options.compactionTimeoutMs }
      : {}),
    ...(options.compactionTimers ? { compactionTimers: options.compactionTimers } : {}),
    ...(options.orderedEventMaxCount !== undefined
      ? { orderedEventMaxCount: options.orderedEventMaxCount }
      : {}),
    ...(options.orderedEventMaxBytes !== undefined
      ? { orderedEventMaxBytes: options.orderedEventMaxBytes }
      : {}),
    ...(options.initialPromptRetryDelayMs !== undefined
      ? { initialPromptRetryDelayMs: options.initialPromptRetryDelayMs }
      : {}),
    ...(options.subagentProbeIntervalMs !== undefined
      ? { subagentProbeIntervalMs: options.subagentProbeIntervalMs }
      : {}),
    ...(options.capacityRetry ? { capacityRetry: options.capacityRetry } : {}),
    ...(options.capacityRetryRandom ? { capacityRetryRandom: options.capacityRetryRandom } : {}),
    ...(options.dispatchJournalMaxRecords !== undefined
      ? { dispatchJournalMaxRecords: options.dispatchJournalMaxRecords }
      : {}),
    ...(options.dispatchJournalMaxBytes !== undefined
      ? { dispatchJournalMaxBytes: options.dispatchJournalMaxBytes }
      : {}),
    ...(options.skillRefreshDebounceMs !== undefined
      ? { skillRefreshDebounceMs: options.skillRefreshDebounceMs }
      : {}),
    skillColdSettleMs: options.skillColdSettleMs ?? 0,
    ...(options.commandChangeProbe ? { commandChangeProbe: options.commandChangeProbe } : {}),
    ...(options.changeEvidence ? { changeEvidence: options.changeEvidence } : {}),
    ...(options.watchRolloutFile ? { watchRolloutFile: options.watchRolloutFile } : {}),
    readOnlyCommandSandboxOff: options.readOnlyCommandSandboxOff ?? (() => undefined),
    ...(options.ensureReadOnlyExecRules
      ? { ensureReadOnlyExecRules: options.ensureReadOnlyExecRules }
      : {}),
  });
  runtimes.add(runtime);
  if (options.deferStart !== true) await runtime.start();

  /**
   * Settles the notification queue *and* the async work it kicks off.
   *
   * Finalization (journal write, render, SSE) is intentionally not awaited by the
   * transport — that is what keeps app-server's outbound queue from stalling — so
   * the test has to let those tasks land before asserting.
   */
  const drain = async () => {
    await engine.getSupervisor().notificationQueue.drainAll();
    await runtime.drainPendingWork();
  };

  const waitForEvent = (predicate: (event: RuntimeSseEvent) => boolean) =>
    new Promise<RuntimeSseEvent>((resolve) => {
      eventWaiters.add({ predicate, resolve });
    });

  return {
    runtime,
    engine,
    events,
    children,
    child: () => children.at(-1)!,
    drain,
    waitForEvent,
  };
}

/** Writes a rollout with real `turn_context` boundaries, as Codex does. */
export function writeRolloutWithTurns(
  threadId: string,
  turns: Array<{ turnId: string; user: string; assistant: string; model?: string }>,
): void {
  const sessionsDir = join(codexHome, "sessions");
  mkdirSync(sessionsDir, { recursive: true });
  const records: unknown[] = [
    {
      type: "session_meta",
      payload: { id: threadId, cwd: "/tmp/ws", timestamp: "2026-07-25T12:00:00.000Z" },
    },
  ];
  for (const turn of turns) {
    records.push({
      type: "turn_context",
      payload: {
        turn_id: turn.turnId,
        cwd: "/tmp/ws",
        ...(turn.model ? { model: turn.model } : {}),
      },
    });
    records.push({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: turn.user }],
      },
    });
    records.push({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: turn.assistant }],
      },
    });
  }
  writeFileSync(
    join(sessionsDir, `${threadId}.jsonl`),
    `${records.map((record) => JSON.stringify(record)).join("\n")}\n`,
    "utf8",
  );
}

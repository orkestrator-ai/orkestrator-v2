/**
 * Efficiency L-3 and D-5 (report 2026-12-05): the startup tmux orphan sweep and
 * the terminal-history retention prune no longer hold `init()`, and so the
 * gateway's ready line, while they walk every environment and every history
 * directory. They still run to completion, and a failure is logged rather than
 * reaching the fatal rejection guard.
 */
import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import * as fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import { OrkestratorBackend } from "./index.js";
import { ManualTime } from "./recurring/test-support.js";
import type { TerminalHistory } from "./terminals/history.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function fakeAgentTools() {
  return {
    start: mock(async () => undefined),
    stop: mock(async () => undefined),
    connection: mock(() => null),
    revokeEnvironment: mock(() => undefined),
  } as never;
}

interface Internals {
  commands: Map<string, (args: Record<string, unknown>, context: unknown) => unknown>;
  runtime: { terminals: { history: TerminalHistory } };
  nativeAgents: { init: () => Promise<void>; reconcileAgentActivity: () => Promise<void> };
  promptQueues: { drainAll: () => Promise<void> };
  agentMail: { refreshPresence: () => Promise<void>; drainInjects: () => Promise<void> };
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function backendWith(stubs: {
  sweep: () => Promise<unknown>;
  prune?: () => Promise<void>;
  realMail?: boolean;
}) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "ork-backend-startup-background-"));
  // A manual clock keeps the 2 s and 60 s jobs from running on their own, so
  // every call counted below is the one startup made.
  const time = new ManualTime(0);
  const backend = new OrkestratorBackend({
    dataDir,
    toolchainBinDir: "",
    appRoot: "",
    resourceRoot: "",
    activityJobClock: { now: time.now, timers: time.timerFactory },
    emit: () => undefined,
    agentTools: fakeAgentTools(),
    startupReapers: { localServers: async () => [], claudeTmuxRuntimes: async () => [] },
  });
  cleanups.push(async () => {
    await backend.shutdown().catch(() => undefined);
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const internals = backend as unknown as Internals;
  const sweep = mock(stubs.sweep);
  internals.commands.set("reconcile_orphaned_tab_resources", sweep);
  internals.commands.set("reconcile_tab_teardowns", async () => ({ completed: 0 }));
  const prune = spyOn(internals.runtime.terminals.history, "pruneStorage");
  if (stubs.prune) prune.mockImplementation(stubs.prune);
  internals.nativeAgents.init = mock(async () => undefined);
  internals.nativeAgents.reconcileAgentActivity = mock(async () => undefined);
  internals.promptQueues.drainAll = mock(async () => undefined);
  if (!stubs.realMail) {
    internals.agentMail.refreshPresence = mock(async () => undefined);
    internals.agentMail.drainInjects = mock(async () => undefined);
  }
  return { backend, sweep, prune, time, dataDir };
}

function logs(): LogCapture {
  const capture = captureLogs();
  cleanups.push(() => capture.restore());
  return capture;
}

describe("OrkestratorBackend startup background work (efficiency L-3, D-5)", () => {
  test("gateway startup proceeds while mail recovery holds presence and delivery", async () => {
    const { backend } = await backendWith({ sweep: async () => undefined, realMail: true });
    const gate = deferred<void>();
    const entered = deferred<void>();
    const storage = backend["context"].storage;
    const interrupted = spyOn(storage, "listInterruptedAgentMailInjects").mockImplementation(
      async () => {
        entered.resolve();
        await gate.promise;
        return [];
      },
    );
    // Recovery finishes before anything lists deliverable mail: a claim or
    // drain listing first could take a message the sweep is still checking.
    // Ordered, not counted, so unrelated startup reads cannot disturb it.
    const order: string[] = [];
    const finish = spyOn(storage, "recoverInterruptedAgentMailInjects");
    const realFinish = finish.getMockImplementation() ?? storage.recoverInterruptedAgentMailInjects;
    finish.mockImplementation(async (...args) => {
      const recovered = await realFinish.apply(storage, args);
      order.push("recovered");
      return recovered;
    });
    const listed = spyOn(storage, "listPendingAgentMailInjects");
    const realList = listed.getMockImplementation() ?? storage.listPendingAgentMailInjects;
    listed.mockImplementation(async (...args) => {
      order.push("listed");
      return realList.apply(storage, args);
    });
    const mail = backend["agentMail"];
    try {
      await backend.init();
      const recovery = mail.init();
      expect(mail.refreshPresence()).toBe(recovery);
      const drain = mail.drainInjects();
      // Recovery synchronizes mailboxes first; it may reach the held step
      // only after backend.init resolved, which no longer waits for it.
      await entered.promise;
      expect(interrupted).toHaveBeenCalledTimes(1);
      expect(finish).not.toHaveBeenCalled();
      let claimed = false;
      const claim = mail
        .claimPipelineWorkerMail("environment", "worker", "request")
        .finally(() => (claimed = true));
      await new Promise((resolve) => setImmediate(resolve));
      expect(claimed).toBe(false);
      expect(order).toEqual([]);
      gate.resolve();
      await Promise.all([drain, recovery, claim]);
      expect(finish).toHaveBeenCalledTimes(1);
      expect(order[0]).toBe("recovered");
      // Completed recovery never sweeps again, even when startup asks.
      await mail.init();
      expect(interrupted).toHaveBeenCalledTimes(1);
      expect(finish).toHaveBeenCalledTimes(1);
    } finally {
      gate.resolve();
      listed.mockRestore();
      interrupted.mockRestore();
      finish.mockRestore();
    }
  });

  test("init() resolves while the tmux sweep and the history prune are still pending, and both finish", async () => {
    const sweepGate = deferred<unknown>();
    const pruneGate = deferred<void>();
    const finished: string[] = [];
    const { backend, sweep, prune, time } = await backendWith({
      sweep: () =>
        sweepGate.promise.then((result) => {
          finished.push("sweep");
          return result;
        }),
      prune: () => pruneGate.promise.then(() => void finished.push("prune")),
    });

    await backend.init();
    expect(sweep).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledTimes(1);
    expect(finished).toEqual([]);

    // The first 60 s job pass joins the startup sweep still in flight
    // instead of starting a second one beside it.
    await time.advance(60_000);
    expect(sweep).toHaveBeenCalledTimes(1);

    sweepGate.resolve({ terminals: 0, nativeSessions: 0, tmuxSessions: 0 });
    pruneGate.resolve();
    await sweepGate.promise;
    await pruneGate.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(finished.sort()).toEqual(["prune", "sweep"]);
  });

  test("a rejected sweep or prune is logged and never becomes an unhandled rejection", async () => {
    const capture = logs();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => void process.off("unhandledRejection", onUnhandled));
    const { backend } = await backendWith({
      sweep: () => Promise.reject(new Error("sweep failed")),
      prune: () => Promise.reject(new Error("prune failed")),
    });

    await backend.init();
    await capture.waitForRecord(
      (record) =>
        record.event === "startup.step-failed" && record.fields?.step === "terminal-history-prune",
    );
    await capture.waitForRecord(
      (record) =>
        record.event === "job.failed" &&
        String(record.fields?.scope ?? "").endsWith(":orphaned-tab-resources"),
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(unhandled).toEqual([]);
  });

  test("logs a filesystem error from the enabled history scan while init succeeds", async () => {
    const capture = logs();
    const { backend, dataDir } = await backendWith({ sweep: async () => undefined });
    const root = path.join(dataDir, "terminal-history");
    const original = fsPromises.opendir;
    const scan = spyOn(fsPromises, "opendir").mockImplementation(((
      ...args: Parameters<typeof original>
    ) => {
      if (args[0] === root)
        return Promise.reject(Object.assign(new Error("fixture opendir failed"), { code: "EIO" }));
      return original(...args);
    }) as typeof original);
    cleanups.push(() => scan.mockRestore());

    await backend.init();
    await capture.waitForRecord(
      (record) =>
        record.event === "startup.step-failed" && record.fields?.step === "terminal-history-prune",
    );
    expect(scan.mock.calls.some(([directory]) => directory === root)).toBe(true);
  });

  test("a sweep handler that throws synchronously is logged too", async () => {
    const capture = logs();
    const { backend, sweep } = await backendWith({
      sweep: () => Promise.resolve(),
      prune: async () => undefined,
    });
    sweep.mockImplementation(() => {
      throw new Error("sweep threw");
    });
    await backend.init();
    await capture.waitForRecord(
      (record) =>
        record.event === "job.failed" &&
        String(record.fields?.scope ?? "").endsWith(":orphaned-tab-resources"),
    );
  });
});

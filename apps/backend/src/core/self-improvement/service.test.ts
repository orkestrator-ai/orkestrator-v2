import { afterEach, describe, expect, test } from "bun:test";
import path from "node:path";
import type { ResolvedSelfImprovementSettings } from "@orkestrator/protocol/self-improvement";
import { captureLogs } from "@orkestrator/protocol/testing/log-capture";
import {
  DAILY_RUN_INTERVAL_MS,
  type SelfImprovementDeps,
  SelfImprovementService,
} from "./service.js";
import type { ModelCall, ModelRunner } from "./insights/model.js";
import { FakeBoard } from "./testing/fake-board.js";
import {
  bundleArchive,
  DAY,
  type EssentialLine,
  HOUR,
  temporaryDirectory,
} from "./testing/fixtures.js";
import { claudeJsonl, writeTranscript } from "./testing/transcript-fixtures.js";

const NOW = Date.parse("2026-11-09T09:00:00.000Z");
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ESSENTIAL: EssentialLine[] = [
  {
    at: NOW - 5 * DAY,
    level: "info",
    area: "backend",
    event: "starting",
    fields: { version: "2.30.0" },
  },
  ...Array.from({ length: 10 }, (_, index): EssentialLine => ({
    at: NOW - 4 * DAY + index * HOUR,
    level: "error",
    area: "storage",
    event: "snapshot.failed",
    fields: { "error.code": "ENOSPC" },
  })),
];

interface Harness {
  service: SelfImprovementService;
  board: FakeBoard;
  timers: Array<{ ms: number; callback: () => void; cancelled: boolean }>;
  config: { enabled: boolean; settings: ResolvedSelfImprovementSettings };
  clock: { now: number };
  exportCalls: number;
  failExport: boolean;
}

function harness(overrides: Partial<SelfImprovementDeps> = {}): Harness {
  const { dir, remove } = temporaryDirectory("self-improvement-service-");
  const clock = { now: NOW };
  const board = new FakeBoard("p1", 100, () => new Date(clock.now));
  const state: Harness = {
    service: undefined as never,
    board,
    timers: [],
    config: {
      enabled: true,
      settings: { projectId: "p1", conversationReview: false, dailyRun: false },
    },
    clock,
    exportCalls: 0,
    failExport: false,
  };
  state.service = new SelfImprovementService({
    dataDir: dir,
    config: async () => state.config,
    projectName: async (id) => (id === "p1" ? "orkestrator-v2" : null),
    exportBundle: async () => {
      state.exportCalls += 1;
      if (state.failExport) throw new Error("/home/someone/secret path");
      return bundleArchive({
        createdAt: state.clock.now,
        appVersion: "2.30.0",
        essential: ESSENTIAL,
      });
    },
    board: () => board,
    ticketCreatedAt: (ticketId) => board.tickets.get(ticketId)?.createdAt,
    claudeLaunch: async () => {
      throw new Error("not used: the conversation review is off");
    },
    now: () => new Date(state.clock.now),
    setTimer: (callback, ms) => {
      const timer = { ms, callback, cancelled: false };
      state.timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    ...overrides,
  });
  cleanups.push(remove, () => state.service.stop());
  return state;
}

async function settle(service: SelfImprovementService): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!(await service.status()).running) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("the run did not finish");
}

describe("starting a run", () => {
  test("refuses while the switch is off, and without a project that exists", async () => {
    const h = harness();
    h.config.enabled = false;
    expect(await h.service.run({ trigger: "manual" })).toMatchObject({
      started: false,
      refusal: "disabled",
    });
    h.config.enabled = true;
    h.config.settings = { ...h.config.settings, projectId: null };
    expect(await h.service.run({ trigger: "manual" })).toMatchObject({
      started: false,
      refusal: "no-project",
    });
    h.config.settings = { ...h.config.settings, projectId: "gone" };
    expect(await h.service.run({ trigger: "manual" })).toMatchObject({
      started: false,
      refusal: "no-project",
    });
    expect(h.exportCalls).toBe(0);
  });

  test("runs in the background, one at a time, and reports what it filed", async () => {
    const h = harness();
    const started = await h.service.run({ trigger: "manual" });
    expect(started.started).toBe(true);
    expect(started.status.running).toMatchObject({ trigger: "manual" });
    expect(await h.service.run({ trigger: "manual" })).toMatchObject({
      started: false,
      refusal: "already-running",
    });
    await settle(h.service);

    const status = await h.service.status();
    expect(status.project).toEqual({ id: "p1", name: "orkestrator-v2" });
    expect(status.lastRun).toMatchObject({ trigger: "manual", outcome: "succeeded" });
    expect(status.lastRun!.created.map((item) => item.signature)).toEqual([
      "storage:snapshot.failed:ENOSPC",
    ]);
    expect(status.tracked).toEqual([
      expect.objectContaining({
        signature: "storage:snapshot.failed:ENOSPC",
        kind: "diagnostics",
        status: "tracking",
        ticket: status.lastRun!.created[0]!.ticket,
        // The board that holds the ticket, so Settings opens it there even
        // after the receiving project changes.
        projectId: "p1",
        createdAt: new Date(NOW).toISOString(),
      }),
    ]);
    expect(h.board.tickets.size).toBe(1);
  });

  test("reports a linked ticket's original creation time and omits it after deletion", async () => {
    const h = harness();
    const createdAt = new Date(NOW - 7 * DAY).toISOString();
    const ticket = "7";
    const signature = "storage:snapshot.failed:ENOSPC";
    h.board.tickets.set(ticket, {
      id: ticket,
      title: "storage snapshot.failed: ENOSPC",
      status: "in-progress",
      createdAt,
      comments: [],
      description: "",
      criteria: "",
      labels: [],
    });

    expect((await h.service.run({ trigger: "manual" })).started).toBe(true);
    await settle(h.service);

    const status = await h.service.status();
    expect(status.lastRun?.linked).toEqual([{ ticket, signature }]);
    expect(status.tracked).toEqual([expect.objectContaining({ ticket, signature, createdAt })]);

    h.board.tickets.delete(ticket);
    const afterDeletion = await h.service.status();
    expect(afterDeletion.tracked[0]).toMatchObject({ ticket, signature });
    expect(afterDeletion.tracked[0]).not.toHaveProperty("createdAt");
  });

  test("reports which stage a run is on while it works, then drops the progress", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      exportBundle: async () => {
        await gate;
        return bundleArchive({ createdAt: NOW, appVersion: "2.30.0", essential: ESSENTIAL });
      },
    });
    const started = await h.service.run({ trigger: "manual" });
    const progress = started.status.running?.progress;
    expect(progress?.lastActivityAt).toBe(new Date(NOW).toISOString());
    expect(progress?.stages.map((stage) => `${stage.step}:${stage.state}`)).toEqual([
      "exporting:running",
      "board:pending",
      "reading-conversations:skipped",
      "grouping-themes:skipped",
      "digesting:pending",
      "filing:pending",
    ]);
    release();
    await settle(h.service);
    expect((await h.service.status()).running).toBeNull();
  });

  test("a setting changed mid-run does not change why the run skipped a stage", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const h = harness({
      exportBundle: async () => {
        await gate;
        return bundleArchive({ createdAt: NOW, appVersion: "2.30.0", essential: ESSENTIAL });
      },
    });
    await h.service.run({ trigger: "manual" });
    // Turned on while the run that started with it off is still working.
    h.config.settings = { ...h.config.settings, conversationReview: true };
    const status = await h.service.status();
    expect(status.settings.conversationReview).toBe(true);
    const skipped = status.running?.progress?.stages.filter((stage) => stage.state === "skipped");
    expect(skipped).toEqual([
      { step: "reading-conversations", state: "skipped", skipReason: "review-off" },
      { step: "grouping-themes", state: "skipped", skipReason: "review-off" },
    ]);
    release();
    await settle(h.service);
  });

  test("with the review on, reports the parts being read and the model call it waits on", async () => {
    const { dir: transcripts, remove } = temporaryDirectory("self-improvement-service-review-");
    cleanups.push(remove);
    const at = NOW - 3 * DAY;
    writeTranscript(
      path.join(transcripts, "projects", "-p", "a.jsonl"),
      claudeJsonl("a", "/home/someone/project", [
        { user: "Use mise, not npm.", at },
        { assistant: "OK.", at: at + 1000 },
      ]),
      at + 2000,
    );
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const calls: ModelCall[] = [];
    let launched: { executable: string } | null = null;
    const h = harness({
      claudeLaunch: async () => ({ executable: "/fake/claude", env: {} }),
      transcriptSources: () => ({
        claudeProjectDirs: [path.join(transcripts, "projects")],
        codexSessionDirs: [],
      }),
      modelRunner: (launch) => {
        launched = launch;
        return (async (call: ModelCall) => {
          calls.push(call);
          await gate;
          return { output: { notes: [] }, costUsd: 0.01 };
        }) as ModelRunner;
      },
    });
    h.config.settings = { ...h.config.settings, conversationReview: true };
    const started = await h.service.run({ trigger: "manual" });
    expect(started.status.running?.progress?.stages.map((stage) => stage.state)).toEqual([
      "running",
      "pending",
      "pending",
      "pending",
      "pending",
      "pending",
    ]);

    // Wait until the notes call is in flight, then read the status the page would.
    for (let attempt = 0; attempt < 200 && calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(calls).toHaveLength(1);
    expect(launched).toMatchObject({ executable: "/fake/claude" });
    const progress = (await h.service.status()).running?.progress;
    expect(progress?.stages.find((stage) => stage.step === "reading-conversations")?.state).toBe(
      "running",
    );
    expect(progress?.conversations).toEqual({
      filesChecked: 1,
      files: 1,
      parts: 1,
      read: 0,
      failed: 0,
      notesAdded: 0,
      waiting: 0,
    });
    expect(progress?.modelCalls).toEqual({
      inFlight: 1,
      oldestStartedAt: new Date(NOW).toISOString(),
      timeoutMs: 600_000,
    });

    release();
    await settle(h.service);
    const status = await h.service.status();
    expect(status.running).toBeNull();
    expect(status.lastRun).toMatchObject({ outcome: "succeeded", conversations: { read: 1 } });
  });

  test("a failed export is recorded with a fixed reason, never the error text", async () => {
    const h = harness();
    h.failExport = true;
    await h.service.run({ trigger: "manual" });
    await settle(h.service);
    const { lastRun } = await h.service.status();
    expect(lastRun).toMatchObject({
      outcome: "failed",
      error: "Could not export this machine's diagnostics.",
    });
    expect(JSON.stringify(lastRun)).not.toContain("secret path");
  });

  test("the failure log names the step and the error type, never its text", async () => {
    const capture = captureLogs();
    cleanups.push(() => capture.restore());
    const h = harness();
    h.failExport = true;
    await h.service.run({ trigger: "manual" });
    await settle(h.service);
    const failed = capture.records().find((record) => record.event === "run.failed");
    expect(failed?.fields).toMatchObject({ reason: "exporting" });
    expect(capture.lines.join("\n")).not.toContain("secret path");
  });

  test("a backend without the data directory's writer lease never runs", async () => {
    let writer = false;
    const h = harness({ isWriter: () => writer });
    h.config.settings = { ...h.config.settings, dailyRun: true };
    expect(await h.service.run({ trigger: "manual" })).toMatchObject({
      started: false,
      refusal: "not-writer",
    });
    await h.service.checkDaily();
    expect(h.exportCalls).toBe(0);
    expect((await h.service.status()).running).toBeNull();

    writer = true;
    await h.service.checkDaily();
    await settle(h.service);
    expect(h.exportCalls).toBe(1);
  });
});

describe("the daily run", () => {
  test("runs only while the switch and the daily run are on, then waits a day", async () => {
    const h = harness();
    h.service.start();
    expect(h.timers).toHaveLength(1);

    await h.service.checkDaily();
    expect(h.exportCalls).toBe(0);

    h.config.settings = { ...h.config.settings, dailyRun: true };
    h.config.enabled = false;
    await h.service.checkDaily();
    expect(h.exportCalls).toBe(0);

    h.config.enabled = true;
    await h.service.checkDaily();
    await settle(h.service);
    expect(h.exportCalls).toBe(1);
    expect((await h.service.status()).lastRun?.trigger).toBe("daily");

    h.clock.now += DAILY_RUN_INTERVAL_MS - HOUR;
    await h.service.checkDaily();
    expect(h.exportCalls).toBe(1);
    expect((await h.service.status()).nextDailyRunAt).toBe(
      new Date(NOW + DAILY_RUN_INTERVAL_MS).toISOString(),
    );

    h.clock.now += HOUR;
    await h.service.checkDaily();
    await settle(h.service);
    expect(h.exportCalls).toBe(2);
  });

  test("a dry run does not move the daily schedule and files nothing", async () => {
    const h = harness();
    h.config.settings = { ...h.config.settings, dailyRun: true };
    await h.service.run({ trigger: "dry-run" });
    await settle(h.service);
    const status = await h.service.status();
    expect(status.lastRun).toMatchObject({ trigger: "dry-run", outcome: "succeeded" });
    expect(status.lastRun!.wouldCreate).toHaveLength(1);
    expect(h.board.tickets.size).toBe(0);
    expect(status.nextDailyRunAt).toBe(new Date(NOW).toISOString());
  });

  test("stop cancels the timer and refuses new runs", async () => {
    const h = harness();
    h.service.start();
    await h.service.stop();
    expect(h.timers[0]!.cancelled).toBe(true);
    expect(await h.service.run({ trigger: "manual" })).toMatchObject({
      started: false,
      refusal: "disabled",
    });
  });
});

describe("a run on a command node", () => {
  test("reads its connected leaves, goes on without the ones that fail, and reports each", async () => {
    const capture = captureLogs();
    cleanups.push(() => capture.restore());
    const leafLines: EssentialLine[] = [
      {
        at: NOW - 5 * DAY,
        level: "info",
        area: "backend",
        event: "starting",
        fields: { version: "2.31.0" },
      },
      ...Array.from({ length: 12 }, (_, index): EssentialLine => ({
        at: NOW - 4 * DAY + index * HOUR,
        level: "error",
        area: "tmux",
        event: "poll.failed",
      })),
    ];
    const leaves = [
      {
        nodeId: "bk_vps",
        name: "VPS",
        diagnostics: async () =>
          bundleArchive({ createdAt: NOW, appVersion: "2.31.0", essential: leafLines }),
        conversations: async () => ({ segments: [], skipped: [], waiting: 0 }),
      },
      {
        nodeId: "bk_old",
        name: "Old",
        diagnostics: async () => {
          throw new Error("Unknown backend command: collect_self_improvement_diagnostics");
        },
        conversations: async () => ({ segments: [], skipped: [], waiting: 0 }),
      },
      {
        nodeId: "bk_away",
        name: "Away",
        diagnostics: async () => {
          throw new Error("/home/someone/secret path");
        },
        conversations: async () => ({ segments: [], skipped: [], waiting: 0 }),
      },
      {
        nodeId: "bk_bad_health",
        name: "Invalid health",
        diagnostics: async () =>
          bundleArchive({
            createdAt: NOW,
            health: [{ kind: "started", at: Number.MAX_VALUE, pid: 2, startedAt: NOW }],
          }),
        conversations: async () => ({ segments: [], skipped: [], waiting: 0 }),
      },
    ];
    const h = harness({
      fleet: async () => ({ self: { nodeId: "bk_desk", name: "Desk" }, leaves }),
    });
    await h.service.run({ trigger: "manual" });
    await settle(h.service);

    const { lastRun } = await h.service.status();
    expect(lastRun?.outcome).toBe("succeeded");
    expect(lastRun?.machines).toEqual([
      {
        nodeId: "bk_vps",
        name: "VPS",
        diagnostics: "read",
        appVersion: "2.31.0",
        conversations: "off",
        conversationParts: 0,
      },
      {
        nodeId: "bk_old",
        name: "Old",
        diagnostics: "needs-update",
        conversations: "off",
        conversationParts: 0,
      },
      {
        nodeId: "bk_away",
        name: "Away",
        diagnostics: "failed",
        conversations: "off",
        conversationParts: 0,
      },
      {
        nodeId: "bk_bad_health",
        name: "Invalid health",
        diagnostics: "failed",
        conversations: "off",
        conversationParts: 0,
      },
    ]);
    // The leaf's own problem was filed alongside this machine's.
    expect(lastRun?.created.map((item) => item.signature)).toContain("tmux:poll.failed");
    expect(lastRun?.created.map((item) => item.signature)).toContain(
      "storage:snapshot.failed:ENOSPC",
    );
    expect(
      capture.records().find((record) => record.event === "run.finished")?.fields,
    ).toMatchObject({ leaves: 4, leavesRead: 1 });
    expect(capture.lines.join("\n")).not.toContain("secret path");
  });

  test("a node with no connected leaves runs and reports as before", async () => {
    const h = harness({ fleet: async () => null });
    await h.service.run({ trigger: "manual" });
    await settle(h.service);
    const { lastRun } = await h.service.status();
    expect(lastRun?.outcome).toBe("succeeded");
    expect(lastRun?.machines).toBeUndefined();
  });
});

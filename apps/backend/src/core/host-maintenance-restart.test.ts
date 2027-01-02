import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostUpdaterKind } from "@orkestrator/protocol/host-maintenance";
import { hostRestartJobFixture } from "@orkestrator/protocol/testing/host-maintenance-fixtures";
import { HostMaintenanceService } from "./host-maintenance.js";
import { keepRestartJob, type HostRestartFacts } from "./host-restart-jobs.js";

let dataDir: string;
let clock: number;
let ids: number;
const services: HostMaintenanceService[] = [];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "ork-host-restart-"));
  clock = Date.parse("2026-10-16T12:00:00.000Z");
  ids = 0;
});

afterEach(async () => {
  for (const service of services.splice(0)) service.close();
  await rm(dataDir, { recursive: true, force: true });
});

/** A process on the host; each call is a later one over the same store. */
function start(
  options: {
    version?: string;
    updater?: HostUpdaterKind;
    restarter?: HostUpdaterKind;
    runsAs?: HostRestartFacts["runsAs"] | null;
    ready?: boolean;
  } = {},
) {
  const service = new HostMaintenanceService({
    dataDir,
    updater: options.updater ?? "standalone",
    restarter: options.restarter,
    version: options.version ?? "2.50.0",
    emit: () => undefined,
    now: () => (clock += 1_000),
    newId: () => `id-${(ids += 1)}`,
    startedAt: new Date((clock += 60_000)).toISOString(),
    ...(options.runsAs === null
      ? {}
      : { restart: { runsAs: options.runsAs ?? "service", byHand: "Run: restart it" } }),
  });
  services.push(service);
  service.init();
  if (options.ready ?? true) service.markReady();
  return service;
}

const restartOf = (service: HostMaintenanceService) => service.snapshot().restart!;

describe("restarting without an update", () => {
  test("the next process settles the job with its own start time and version", () => {
    const before = start();
    const { startedAt } = restartOf(before);
    const job = before.requestRestart({ requestId: "r-1", drain: "now" });
    expect(job).toMatchObject({
      state: "requested",
      fromStartedAt: startedAt,
      fromVersion: "2.50.0",
      startedAt: null,
      idleDeadline: null,
    });
    before.report({ type: "restart", jobId: job.id, state: "restarting" });

    const after = start({ version: "2.50.1", ready: false });
    // Not before it is ready: one that never gets there restarted nothing.
    expect(restartOf(after).job?.state).toBe("restarting");
    after.markReady();
    const settled = restartOf(after);
    expect(settled.startedAt).not.toBe(startedAt);
    expect(settled.job).toMatchObject({
      id: job.id,
      state: "succeeded",
      startedAt: settled.startedAt,
      version: "2.50.1",
    });
    // An app installs an update it has downloaded as it quits.
    expect(settled.job?.note).toBe("The version changed from 2.50.0 to 2.50.1.");
    // An update job is a separate record.
    expect(after.snapshot().job).toBeNull();
  });

  test("the same request again answers with its job, also after the restart", () => {
    const before = start();
    const job = before.requestRestart({ requestId: "r-1" });
    expect(before.requestRestart({ requestId: "r-1", drain: "now" })).toEqual(job);
    before.report({ type: "restart", jobId: job.id, state: "restarting" });
    const after = start();
    expect(after.requestRestart({ requestId: "r-1" })).toMatchObject({
      id: job.id,
      state: "succeeded",
    });
    expect(restartOf(after).job?.note).toBeUndefined();
    // Also once a later one has run.
    after.requestRestart({ requestId: "r-2" });
    expect(after.requestRestart({ requestId: "r-1" }).id).toBe(job.id);
    expect(restartOf(after).job?.requestId).toBe("r-2");
  });

  test("a request whose job is no longer kept is refused, not carried out again", () => {
    const before = start();
    const first = before.requestRestart({ requestId: "r-1", drain: "now" });
    before.report({ type: "restart", jobId: first.id, state: "restarting" });
    const service = start();
    for (let later = 0; later < 50; later += 1)
      service.cancelRestart(service.requestRestart({ requestId: `later-${later}` }).id);
    const newest = restartOf(service).job;
    for (const process of [service, start()]) {
      expect(() => process.requestRestart({ requestId: "r-1" })).toThrow(
        "Nothing was restarted again",
      );
      expect(restartOf(process).job).toEqual(newest);
    }
  });

  test("a request is forgotten only after 30 days, and until then there may be no room", () => {
    const at = Date.parse("2026-10-16T12:00:00.000Z");
    const day = 24 * 60 * 60_000;
    const kept = (oldest: number) => ({
      jobs: Array.from({ length: 50 }, (_, index) =>
        hostRestartJobFixture({ requestId: `job-${index}` }),
      ),
      past: Array.from({ length: 1_000 }, (_, index) => ({
        requestId: `past-${index}`,
        requestedAt: new Date(index === 999 ? oldest : at).toISOString(),
      })),
    });
    const job = hostRestartJobFixture({ requestId: "new" });
    expect(keepRestartJob(kept(at - 29 * day), job, at)).toBeNull();
    const next = keepRestartJob(kept(at - 31 * day), job, at)!;
    expect(next.jobs).toHaveLength(50);
    expect(next.jobs[0]!.requestId).toBe("new");
    expect(next.past).toHaveLength(1_000);
    expect(next.past[0]!.requestId).toBe("job-49");
    expect(next.past.at(-1)!.requestId).toBe("past-998");
  });

  test("a restart for another reason counts, and says so", () => {
    start().requestRestart({ requestId: "r-1" });
    expect(restartOf(start()).job).toMatchObject({
      state: "succeeded",
      note: expect.stringContaining("another reason"),
    });
  });

  test("a return after the machine was given up on says how late it was", () => {
    const before = start();
    const job = before.requestRestart({ requestId: "r-1", drain: "now" });
    before.report({ type: "restart", jobId: job.id, state: "restarting" });
    clock += 46 * 60_000;
    expect(restartOf(start()).job).toMatchObject({
      state: "succeeded",
      note: "It came back only after 47 minutes, so someone may have started it by hand.",
    });
  });

  test("it waits for idle unless told otherwise, within bounds", () => {
    const service = start();
    for (const maxWaitSeconds of [59, 86_401, 1.5])
      expect(() => service.requestRestart({ requestId: "r-0", maxWaitSeconds })).toThrow(
        "maxWaitSeconds",
      );
    expect(() => service.requestRestart({ requestId: "not valid" })).toThrow("requestId");
    const job = service.requestRestart({ requestId: "r-1", maxWaitSeconds: 600 });
    expect(job.drain).toBe("when-idle");
    expect(Date.parse(job.idleDeadline!) - Date.parse(job.requestedAt)).toBe(600_000);
  });

  test("one restart or update runs at a time", () => {
    const service = start();
    const update = service.requestUpdate({ requestedVersion: null });
    expect(() => service.requestRestart({ requestId: "r-1" })).toThrow("An update is in progress");
    service.cancelUpdate(update.id);
    service.requestRestart({ requestId: "r-1" });
    expect(() => service.requestRestart({ requestId: "r-2" })).toThrow("already in progress");
    expect(() => service.requestUpdate({ requestedVersion: null })).toThrow(
      "A restart is already in progress",
    );
  });

  test("it can be cancelled until it begins, and late reports change nothing", () => {
    const service = start();
    const job = service.requestRestart({ requestId: "r-1" });
    service.report({ type: "restart", jobId: job.id, state: "waiting-for-idle" });
    expect(() => service.cancelRestart("other")).toThrow("not in progress");
    expect(service.cancelRestart(job.id).state).toBe("cancelled");
    service.report({ type: "restart", jobId: job.id, state: "restarting" });
    expect(restartOf(service).job?.state).toBe("cancelled");
    // A cancelled one is not taken for a restart that happened.
    expect(restartOf(start()).job?.state).toBe("cancelled");

    const begun = service.requestRestart({ requestId: "r-2" });
    service.report({ type: "restart", jobId: begun.id, state: "restarting" });
    expect(() => service.cancelRestart(begun.id)).toThrow("already restarting");
    service.report({ type: "restart", jobId: begun.id, state: "failed", error: "Still here" });
    expect(restartOf(service).job).toMatchObject({ state: "failed", error: "Still here" });
  });

  test("a backend nothing would start again keeps running and says why", () => {
    const manual = start({ updater: "none", runsAs: "manual" });
    expect(restartOf(manual)).toMatchObject({
      available: false,
      reason: expect.stringContaining("started by hand"),
      byHand: "Run: restart it",
    });
    expect(() => manual.requestRestart({ requestId: "r-1" })).toThrow("started by hand");
    expect(restartOf(manual).job).toBeNull();
    // A development app, or one run from an unpacked folder.
    expect(restartOf(start({ updater: "none", runsAs: "desktop" })).reason).toContain(
      "Only an installed release can",
    );
  });

  test("the app is asked only once its executor is there", () => {
    const service = start({ updater: "desktop", runsAs: "desktop" });
    expect(restartOf(service).available).toBe(false);
    expect(() => service.requestRestart({ requestId: "r-1" })).toThrow("not finished starting");
    service.report({ type: "ready" });
    expect(restartOf(service)).toMatchObject({ available: true, reason: null });
  });

  test("an app that leaves updates to pacman is restarted, never updated", () => {
    const pacmanApp = { updater: "none", restarter: "desktop", runsAs: "desktop" } as const;
    const before = start(pacmanApp);
    expect(() => before.requestRestart({ requestId: "r-1" })).toThrow("not finished starting");
    before.report({ type: "ready" });
    expect(restartOf(before)).toMatchObject({ available: true, reason: null });
    expect(before.snapshot().updater).toMatchObject({ kind: "none", available: false });
    expect(() => before.requestCheck()).toThrow("Update Orkestrator on the host itself");
    expect(() => before.requestUpdate({ requestedVersion: null })).toThrow(
      "Update Orkestrator on the host itself",
    );
    const job = before.requestRestart({ requestId: "r-1", drain: "now" });
    before.report({ type: "restart", jobId: job.id, state: "restarting" });
    // pacman replaced the app while it was running.
    expect(restartOf(start({ ...pacmanApp, version: "2.50.1" })).job).toMatchObject({
      state: "succeeded",
      version: "2.50.1",
      note: "The version changed from 2.50.0 to 2.50.1.",
    });
  });

  test("a backend that does not know how it runs offers no restart", () => {
    const service = start({ runsAs: null });
    expect(service.snapshot().restart).toBeUndefined();
    expect(() => service.requestRestart({ requestId: "r-1" })).toThrow("does not know");
  });
});

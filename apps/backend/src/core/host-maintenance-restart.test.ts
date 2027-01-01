import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostUpdaterKind } from "@orkestrator/protocol/host-maintenance";
import { HostMaintenanceService } from "./host-maintenance.js";
import type { HostRestartFacts } from "./host-restart-jobs.js";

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
    runsAs?: HostRestartFacts["runsAs"] | null;
    ready?: boolean;
  } = {},
) {
  const service = new HostMaintenanceService({
    dataDir,
    updater: options.updater ?? "standalone",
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
    expect(settled.job?.note).toBeUndefined();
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
    // Also once a later one has run.
    after.requestRestart({ requestId: "r-2" });
    expect(after.requestRestart({ requestId: "r-1" }).id).toBe(job.id);
    expect(restartOf(after).job?.requestId).toBe("r-2");
  });

  test("a restart for another reason counts, and says so", () => {
    start().requestRestart({ requestId: "r-1" });
    expect(restartOf(start()).job).toMatchObject({
      state: "succeeded",
      note: expect.stringContaining("another reason"),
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
    // An app that is not an installed build, such as a development one.
    expect(restartOf(start({ updater: "none", runsAs: "desktop" })).reason).toContain(
      "not an installed build",
    );
  });

  test("the app is asked only once its executor is there", () => {
    const service = start({ updater: "desktop", runsAs: "desktop" });
    expect(restartOf(service).available).toBe(false);
    expect(() => service.requestRestart({ requestId: "r-1" })).toThrow("not finished starting");
    service.report({ type: "ready" });
    expect(restartOf(service)).toMatchObject({ available: true, reason: null });
  });

  test("a backend that does not know how it runs offers no restart", () => {
    const service = start({ runsAs: null });
    expect(service.snapshot().restart).toBeUndefined();
    expect(() => service.requestRestart({ requestId: "r-1" })).toThrow("does not know");
  });
});

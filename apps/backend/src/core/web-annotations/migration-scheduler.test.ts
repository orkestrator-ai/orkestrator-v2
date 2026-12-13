/**
 * The backend migration scheduler (`WebAnnotationMigration.step`): bounded
 * discovery and inspection, page rotation and its cap, finalization after a
 * restart, failure backoff, and stopping while a tick is in flight. Ticks
 * are driven directly so nothing here waits on the scheduler's timers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { WebAnnotationService } from "./service.js";
import type { WebAnnotationMigration } from "./migration.js";
import { extractLegacyBrowserAnnotations } from "./migration.js";
import type { WebAnnotationFaultStage } from "./storage.js";
import { ENV_A, createHarness, type ServiceHarness } from "./test-support.js";
import { readStoredEnvironment } from "./test-helpers.js";

let harness: ServiceHarness | undefined;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

const draftKey = (tab: string, env = ENV_A) =>
  `claude:${env}:${encodeURIComponent(`env-${env}:${tab}`)}`;

function note(id: string, comment = "make it bigger") {
  return {
    id,
    source: "browser",
    text: `Browser element annotation ${id}\n\nCSS path: form > button`,
    comment,
  };
}
function draft(notes: ReturnType<typeof note>[], text = "unrelated") {
  return { text, annotations: notes, attachments: [] };
}

/** The scheduler's private state, for driving ticks without timers. */
type Scheduler = {
  active: boolean;
  pending: Map<string, number>;
  candidates: string[];
  step(): Promise<void>;
  tick?: Promise<void>;
};
function scheduler(service: WebAnnotationService): Scheduler {
  const migration = (service as unknown as { migration: WebAnnotationMigration }).migration;
  return migration as unknown as Scheduler;
}
/** Activates the scheduler without arming its timer. */
function activate(service: WebAnnotationService) {
  const s = scheduler(service);
  s.active = true;
  return s;
}

const backups = () => join(harness!.dir, "web-annotations", ENV_A, "migration-backups");

describe("migration scheduler", () => {
  test("a restart after the final draft rewrite completes and removes backups without a client", async () => {
    // Commits after the draft rewrite: the `cleaned` receipt, then completion.
    let commitsAfterRewrite = -1;
    harness = await createHarness({
      faults: (stage: WebAnnotationFaultStage) => {
        if (stage !== "before-manifest-replace" || commitsAfterRewrite < 0) return;
        // The process dies before completion is recorded.
        if (++commitsAfterRewrite === 2) throw new Error("injected crash");
      },
    });
    const key = draftKey("tab-1");
    harness.host.putDraft(key, ENV_A, draft([note("legacy-1")]));
    const save = harness.host.saveComposeDraft.bind(harness.host);
    harness.host.saveComposeDraft = async (...args) => {
      const saved = await save(...args);
      commitsAfterRewrite = 0;
      return saved;
    };
    await expect(harness.service.migrate(ENV_A)).rejects.toThrow();
    expect(extractLegacyBrowserAnnotations(harness.host.drafts.get(key)!.value)).toHaveLength(0);
    expect(await readdir(backups())).toHaveLength(1);
    expect(readStoredEnvironment(harness.dir)!.meta.migration.completedAt).toBeNull();
    commitsAfterRewrite = -1;

    const restarted = await harness.restart();
    const s = activate(restarted);
    for (let n = 0; n < 5 && (s.pending.size || s.candidates.length || n === 0); n++)
      await s.step();
    await expect(readdir(backups())).rejects.toThrow();
    expect((await restarted.migrationStatus(ENV_A)).completedAt).not.toBeNull();
  });

  test("backups left after completion was recorded are removed on the next pass", async () => {
    harness = await createHarness();
    harness.host.putDraft(draftKey("tab-1"), ENV_A, draft([note("legacy-1")]));
    expect((await harness.service.migrate(ENV_A)).completedAt).not.toBeNull();
    // A crash between the completion write and the removal.
    await mkdir(backups(), { recursive: true });
    await writeFile(join(backups(), "left.json"), "{}");
    const s = activate(harness.service);
    for (let n = 0; n < 5 && (s.pending.size || s.candidates.length || n === 0); n++)
      await s.step();
    await expect(readdir(backups())).rejects.toThrow();
  });

  test("a deterministic failure backs off instead of retrying every minute", async () => {
    harness = await createHarness();
    const key = draftKey("duplicate");
    harness.host.putDraft(key, ENV_A, draft([note("dup"), note("dup", "other")]));
    const { service, clock } = harness;
    activate(service);
    const attempts = () =>
      readStoredEnvironment(harness!.dir)!.meta.migration.drafts[key]?.attempts;
    await service.migrate(ENV_A, true);
    expect(attempts()).toBe(1);
    clock.advance(61_000);
    await service.migrate(ENV_A, true);
    expect(attempts()).toBe(2);
    // The second failure waits two minutes, not one.
    clock.advance(61_000);
    await service.migrate(ENV_A, true);
    expect(attempts()).toBe(2);
    clock.advance(60_000);
    await service.migrate(ENV_A, true);
    expect(attempts()).toBe(3);
    // Ten scheduled passes a minute apart add only a few more attempts.
    for (let n = 0; n < 10; n++) {
      clock.advance(60_000);
      await service.migrate(ENV_A, true);
    }
    expect(attempts()).toBeLessThanOrEqual(5);
    // An explicit request retries at once.
    const before = attempts()!;
    await service.migrate(ENV_A);
    expect(attempts()).toBe(before + 1);
  });

  test("one tick inspects a bounded number of environments' drafts", async () => {
    harness = await createHarness();
    const { host, service } = harness;
    const others = Array.from({ length: 12 }, (_, i) => `env-other-${i}`);
    for (const id of others) {
      host.environments.set(id, { id, environmentType: "local", containerId: null });
      host.putDraft(draftKey("tab", id), id, draft([]));
    }
    host.putDraft(draftKey("tab"), ENV_A, draft([note("legacy-1")]));
    const s = activate(service);
    host.draftReads = 0;
    await s.step();
    // Five inspections, plus a page's two reads if one of them had work.
    expect(host.draftReads).toBeLessThanOrEqual(7);
    for (let n = 0; n < 10 && (s.pending.size || s.candidates.length); n++) await s.step();
    expect(extractLegacyBrowserAnnotations(host.drafts.get(draftKey("tab"))!.value)).toHaveLength(
      0,
    );
  });

  test("pages rotate through a large environment and stop at the round cap", async () => {
    harness = await createHarness();
    const { host, service } = harness;
    for (let i = 0; i < 60; i++)
      host.putDraft(draftKey(`tab-${String(i).padStart(2, "0")}`), ENV_A, draft([note(`l${i}`)]));
    const s = activate(service);
    await s.step();
    expect(s.pending.get(ENV_A)).toBe(1);
    await s.step();
    expect(s.pending.get(ENV_A)).toBe(2);
    await s.step();
    expect((await service.migrationStatus(ENV_A)).pendingDrafts).toBe(0);
    expect(s.pending.has(ENV_A)).toBe(false);

    // A round never queues a 41st page for one environment.
    for (let i = 60; i < 90; i++)
      host.putDraft(draftKey(`tab-${i}`), ENV_A, draft([note(`l${i}`)]));
    s.pending.set(ENV_A, 39);
    await s.step();
    expect(s.pending.has(ENV_A)).toBe(false);
  });

  test("close waits for a tick in flight and schedules nothing after it", async () => {
    harness = await createHarness();
    const { host, service } = harness;
    host.putDraft(draftKey("tab"), ENV_A, draft([note("legacy-1")]));
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const list = host.listComposeDrafts.bind(host);
    host.listComposeDrafts = async (...args) => {
      entered.resolve();
      await release.promise;
      return list(...args);
    };
    service.startReconciler();
    await entered.promise;
    const s = scheduler(service);
    let closed = false;
    const closing = service.close().then(() => {
      closed = true;
    });
    await Promise.resolve();
    expect(closed).toBe(false);
    release.resolve();
    await closing;
    expect(s.active).toBe(false);
    // The tick stopped at the first check after the stop: no draft was rewritten.
    expect(extractLegacyBrowserAnnotations(host.drafts.get(draftKey("tab"))!.value)).toHaveLength(
      1,
    );
  });

  test("status advertises backend scheduling only while the scheduler runs", async () => {
    harness = await createHarness();
    expect((await harness.service.migrationStatus(ENV_A)).scheduling).toBeUndefined();
    activate(harness.service);
    expect((await harness.service.migrationStatus(ENV_A)).scheduling).toBe("backend");
  });
});

/**
 * Legacy browser-annotation migration, backend side ("Legacy migration" in
 * docs/architecture/web-page-annotations.md).
 *
 * Browser notes used to be copied into every open native compose draft as
 * `TranscriptAnnotation { source: "browser" }` plus a screenshot attachment.
 * This moves them into durable threads without losing notes, evidence, or
 * uncertain sends:
 *
 * 1. Read a draft at revision R; derive import identity
 *    (environmentId, legacyAnnotationId) and variant hashes.
 * 2. Commit imported records and a migration receipt (draft key, revision,
 *    legacy ids, content-free screenshot references, and the native session
 *    ownership seen at inventory time). Re-running is a no-op.
 * 3. Compare-and-swap the source draft at R, replacing only the imported
 *    browser annotations with lightweight migrated references (`migratedTo`)
 *    and removing their linked attachments. A changed draft is left
 *    untouched and retried later from its new revision.
 * 4. Record completion after cleanup.
 *
 * Drafts whose native session has a pending/unknown dispatch are imported
 * read-only and never mutated. Older clients that re-persist an imported
 * note are mapped to the existing thread on save (`mapMigratedComposeDraft`),
 * and dirty in-memory drafts are reconciled through the same import
 * (`reconcileDraft`). Nothing here manufactures completion or resolution,
 * and logs never contain draft text or paths.
 *
 * `WebAnnotationMigration` is a collaborator of `WebAnnotationService`, not a
 * layer of it. The backend discovers work from persisted drafts on startup
 * and periodically. The compatible migrate command shares the same page lock.
 */
import { mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import {
  EMPTY_WEB_ANNOTATION_REDACTION,
  WEB_ANNOTATION_LIMITS,
  WEB_ANNOTATION_SCHEMA_VERSION,
  type WebAnnotation,
  type WebAnnotationDraftReconciliation,
  type WebAnnotationMigratedReference,
  type WebAnnotationMigrationStatus,
} from "@orkestrator/protocol/web-annotations";
import { isSafeRelativePath } from "@orkestrator/protocol/web-annotations-validation";
import { decodeBase64Png, validatePngBytes, type ValidatedPng } from "./assets.js";
import {
  extractLegacyBrowserAnnotations,
  hasUnmigratedBrowserAnnotations,
  isRecord,
  legacyAnnotationId,
  legacyTitle,
  pendingDispatchRequestId,
  composeDraftSessionKey,
  replaceLegacyBrowserAnnotations,
  sha,
  type LegacyBrowserAnnotation,
} from "./migration-drafts.js";
import {
  WebAnnotationServiceError,
  errorOutcome,
  stableStringify,
  type WebAnnotationContext,
  type WebAnnotationHostComposeDraft,
  type WebAnnotationHostEnvironment,
} from "./context.js";
import type { WebAnnotationThreads } from "./service-threads.js";
import {
  writeDurable,
  type ManifestMigrationOwnership,
  type ManifestMigrationScreenshot,
  type WebAnnotationEnvironmentStore,
  type WebAnnotationManifest,
  type WebAnnotationTransaction,
} from "./storage.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("web-annotations");

export {
  composeDraftSessionKey,
  extractLegacyBrowserAnnotations,
  removeLegacyBrowserAnnotations,
  replaceLegacyBrowserAnnotations,
  type LegacyBrowserAnnotation,
} from "./migration-drafts.js";

/** Drafts processed per `migrate` call; callers repeat until nothing is pending. */
export const WEB_ANNOTATION_MIGRATION_PAGE = 25;
/** Legacy notes imported per `reconcileDraft` call. */
const RECONCILE_ITEMS = 50;
const MAX_SCREENSHOT_RECORDS = 50;

type NativeOwnership = Map<string, unknown> | null;

// Replacement is keyed by id. Never remove multiple originals on the
// strength of a receipt for only one of them.
function ambiguousIds(value: unknown) {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  if (isRecord(value) && Array.isArray(value.annotations)) {
    for (const note of value.annotations) {
      if (
        !isRecord(note) ||
        note.source !== "browser" ||
        note.migratedTo !== undefined ||
        typeof note.id !== "string"
      )
        continue;
      if (seen.has(note.id)) duplicates.add(note.id);
      seen.add(note.id);
    }
  }
  return duplicates;
}

export class WebAnnotationMigration {
  private readonly migrations = new Map<string, Promise<WebAnnotationMigrationStatus>>();

  constructor(
    private readonly ctx: WebAnnotationContext,
    private readonly threads: WebAnnotationThreads,
  ) {}

  private timer?: ReturnType<typeof setTimeout>;
  private active = false;
  private tick?: Promise<void>;
  private readonly pending = new Map<string, number>();
  private readonly more = new Set<string>();
  private readonly cursors = new Map<string, string>();

  start() {
    if (this.active || !this.ctx.options.storage?.composeDraftEnvironmentIds) return;
    this.active = true;
    this.schedule(0);
  }
  stop() {
    this.active = false;
    clearTimeout(this.timer);
    this.pending.clear();
    this.cursors.clear();
    this.more.clear();
  }
  async close() {
    this.stop();
    await this.tick;
    await Promise.allSettled(this.migrations.values());
  }
  private schedule(delay: number) {
    if (!this.active) return;
    this.timer = setTimeout(() => {
      this.tick = this.step()
        .catch((error) => log.warn("migration.scan-failed", { code: errorOutcome(error) }))
        .finally(() => this.schedule(this.pending.size ? 200 : 60_000));
    }, delay);
    this.timer.unref();
  }
  private async step() {
    if (this.ctx.rolloutMode !== "enabled") {
      this.pending.clear();
      return;
    }
    if (!this.pending.size) {
      const ids = await this.ctx.options.storage?.composeDraftEnvironmentIds?.(
        hasUnmigratedBrowserAnnotations,
      );
      if (!this.active || !ids) return;
      for (const id of ids) this.pending.set(id, 0);
      for (const id of Array.from(this.cursors.keys()))
        if (!this.pending.has(id)) this.cursors.delete(id);
    }
    const next = this.pending.entries().next();
    if (next.done) return;
    const [id, batches] = next.value;
    this.pending.delete(id);
    if (!(await this.ctx.hostEnvironment(id)) || !this.active) return;
    await this.migrate(id);
    if (this.active && this.more.delete(id) && batches < 39) this.pending.set(id, batches + 1);
  }

  private migrationHost() {
    const host = this.ctx.options.storage;
    if (!host?.listComposeDrafts || !host.getComposeDraft || !host.saveComposeDraft) {
      throw new WebAnnotationServiceError("Web annotation migration is unavailable");
    }
    return {
      listComposeDrafts: host.listComposeDrafts.bind(host),
      getComposeDraft: host.getComposeDraft.bind(host),
      saveComposeDraft: host.saveComposeDraft.bind(host),
      listNativeAgentSessions: host.listNativeAgentSessions?.bind(host),
    };
  }

  async migrationStatus(environmentId: string): Promise<WebAnnotationMigrationStatus> {
    const store = await this.ctx.env(environmentId);
    const host = this.ctx.options.storage;
    const drafts = host?.listComposeDrafts
      ? await host.listComposeDrafts("environment", environmentId).catch(() => null)
      : null;
    return this.computeStatus(environmentId, store.manifest, drafts);
  }

  private computeStatus(
    environmentId: string,
    manifest: WebAnnotationManifest,
    drafts: WebAnnotationHostComposeDraft[] | null,
  ): WebAnnotationMigrationStatus {
    const migration = manifest.migration;
    let pending = 0;
    let deferred = 0;
    let failed = 0;
    if (drafts) {
      for (const draft of drafts) {
        if (extractLegacyBrowserAnnotations(draft.value).length === 0) continue;
        const state = migration.drafts[draft.draftKey]?.state;
        if (
          state === "deferred" &&
          migration.drafts[draft.draftKey]!.sourceRevision === draft.revision
        )
          deferred++;
        else if (
          state === "failed" &&
          migration.drafts[draft.draftKey]!.sourceRevision === draft.revision
        )
          failed++;
        else pending++;
      }
    } else {
      for (const record of Object.values(migration.drafts)) {
        if (record.state === "imported") pending++;
        else if (record.state === "deferred") deferred++;
        else if (record.state === "failed") failed++;
      }
    }
    return {
      environmentId,
      action: !drafts
        ? "refresh"
        : failed + deferred > 0
          ? "retry"
          : pending > 0
            ? "refresh"
            : "none",
      scannedDrafts: Object.keys(migration.drafts).length,
      importedAnnotations: Object.keys(migration.imports).length,
      pendingDrafts: pending,
      deferredDrafts: deferred,
      failedDrafts: failed,
      completedAt: pending + deferred + failed === 0 ? migration.completedAt : null,
    };
  }

  /** Resumable, bounded migration pass for one environment. */
  migrate(environmentId: string): Promise<WebAnnotationMigrationStatus> {
    const existing = this.migrations.get(environmentId);
    if (existing) return existing;
    const run = this.runMigration(environmentId).finally(() =>
      this.migrations.delete(environmentId),
    );
    this.migrations.set(environmentId, run);
    return run;
  }

  /** Session key → pending dispatch, or null when sessions cannot be read. */
  private async nativeOwnership(
    host: ReturnType<WebAnnotationMigration["migrationHost"]>,
    environmentId: string,
  ): Promise<NativeOwnership> {
    try {
      const sessions = host.listNativeAgentSessions ? await host.listNativeAgentSessions() : [];
      const pending = new Map<string, unknown>();
      for (const session of sessions) {
        if (session.environmentId === environmentId && session.pendingDispatch) {
          pending.set(session.logicalSessionKey, session.pendingDispatch);
        }
      }
      return pending;
    } catch {
      return null;
    }
  }

  private ownershipOf(
    draftKey: string,
    environmentId: string,
    native: NativeOwnership,
  ): ManifestMigrationOwnership {
    const logicalSessionKey = composeDraftSessionKey(draftKey, environmentId);
    if (native === null) return { logicalSessionKey, pendingDispatch: "unknown" };
    const pending = logicalSessionKey === null ? undefined : native.get(logicalSessionKey);
    if (pending === undefined) return { logicalSessionKey, pendingDispatch: false };
    const requestId = pendingDispatchRequestId(pending);
    return {
      logicalSessionKey,
      pendingDispatch: true,
      ...(requestId ? { pendingRequestId: requestId } : {}),
    };
  }

  private async runMigration(environmentId: string): Promise<WebAnnotationMigrationStatus> {
    const host = this.migrationHost();
    const store = await this.ctx.env(environmentId);
    const environment = await this.ctx.hostEnvironment(environmentId);
    if (!environment) throw new WebAnnotationServiceError("Environment not found");
    const drafts = (await host.listComposeDrafts("environment", environmentId))
      .filter((draft) => draft.ownerType === "environment" && draft.ownerId === environmentId)
      .sort((a, b) => (a.draftKey < b.draftKey ? -1 : a.draftKey > b.draftKey ? 1 : 0));

    // A pending or unknown native dispatch owns its submitted snapshot.
    const native = await this.nativeOwnership(host, environmentId);

    // Resume after the last attempted key. A whole page of conflicts or
    // deferred deliveries must not hide later drafts.
    const cursor = this.cursors.get(environmentId);
    const start = cursor ? drafts.findIndex((d) => d.draftKey > cursor) : 0;
    if (start > 0) drafts.push(...drafts.splice(0, start));
    this.more.delete(environmentId);
    let processed = 0;
    for (const draft of drafts) {
      const legacy = extractLegacyBrowserAnnotations(draft.value);
      if (legacy.length === 0) continue;
      const record = store.manifest.migration.drafts[draft.draftKey];
      const ownership = this.ownershipOf(draft.draftKey, environmentId, native);
      if (record?.sourceRevision === draft.revision) {
        if (record.state === "deferred" && ownership.pendingDispatch !== false) continue;
        const elapsed = this.ctx.nowMs() - Date.parse(record.updatedAt);
        if (
          (record.state === "failed" || record.state === "imported") &&
          elapsed >= 0 &&
          elapsed < 60_000 &&
          this.active
        )
          continue;
      }
      if (processed >= WEB_ANNOTATION_MIGRATION_PAGE) {
        if (this.active) this.more.add(environmentId);
        break;
      }
      processed++;
      if (this.active) this.cursors.set(environmentId, draft.draftKey);
      try {
        if (ambiguousIds(draft.value).size)
          throw new WebAnnotationServiceError("Duplicate annotation identifiers");
        // A single unusually large draft must not bypass the page bound.
        // CAS replaces just this slice. The rest remain in the source draft.
        const batch = legacy.slice(0, RECONCILE_ITEMS);
        await this.migrateDraft(store, environment, draft, batch, ownership, host);
        if (this.active && legacy.length > batch.length && ownership.pendingDispatch === false)
          this.more.add(environmentId);
      } catch (error) {
        const reason = errorOutcome(error);
        log.warn("migration.draft-failed", { code: reason });
        this.ctx.metrics.recordMigration("failed");
        await store
          .mutate((tx) => {
            tx.markEssential();
            tx.manifest.migration.drafts[draft.draftKey] = {
              state: "failed",
              sourceRevision: draft.revision,
              legacyIds: legacy.slice(0, RECONCILE_ITEMS).map((item) => item.id),
              reason,
              ownership,
              updatedAt: tx.now,
            };
            tx.markDirty();
          })
          .catch(() => undefined);
      }
    }

    const latestDrafts = await host
      .listComposeDrafts("environment", environmentId)
      .catch(() => null);
    const status = this.computeStatus(environmentId, store.manifest, latestDrafts);
    if (
      latestDrafts &&
      status.pendingDrafts + status.deferredDrafts + status.failedDrafts === 0 &&
      !store.manifest.migration.completedAt
    ) {
      await store.mutate((tx) => {
        tx.markEssential();
        tx.manifest.migration.completedAt = tx.now;
        tx.markDirty();
      });
      // Validation succeeded: the private backups are no longer needed.
      await rm(join(store.dir, "migration-backups"), { recursive: true, force: true }).catch(
        () => undefined,
      );
      return this.computeStatus(environmentId, store.manifest, latestDrafts);
    }
    return status;
  }

  /**
   * Import legacy notes into threads in one commit. Screenshots are read
   * (outside the write queue) only for captures that do not exist yet; an
   * unreadable file becomes explicit missing evidence. `record` adds the
   * caller's migration receipt to the same commit.
   */
  private async importLegacy(
    store: WebAnnotationEnvironmentStore,
    environment: WebAnnotationHostEnvironment,
    legacy: LegacyBrowserAnnotation[],
    record?: (tx: WebAnnotationTransaction, screenshots: ManifestMigrationScreenshot[]) => void,
  ): Promise<number> {
    const environmentId = store.environmentId;
    const assets = new Map<string, string | null>();
    const screenshots: ManifestMigrationScreenshot[] = [];
    const held: string[] = [];
    try {
      for (const item of legacy) {
        const imported = store.manifest.migration.imports[item.id];
        const existing = imported?.captureVariants.includes(sha(item.text)) ?? false;
        let assetId: string | null = null;
        if (item.screenshotPath && !existing) {
          const png = await this.readLegacyScreenshot(environment, item.screenshotPath).catch(
            () => null,
          );
          if (png) {
            const stored = await this.ctx.storeAssetBytes(store, png).catch(() => null);
            if (stored) {
              assetId = stored.asset.id;
              this.ctx.holdAssets([assetId]);
              held.push(assetId);
            }
          }
        }
        assets.set(item.id, assetId);
        if (item.screenshotPath && screenshots.length < MAX_SCREENSHOT_RECORDS) {
          screenshots.push({
            legacyId: item.id,
            referenceDigest: sha(item.screenshotPath),
            assetId,
            outcome: existing ? "existing" : assetId ? "imported" : "missing",
          });
        }
      }
      const before = new Set(Object.keys(store.manifest.migration.imports));
      await store.mutate((tx) => {
        tx.markEssential();
        for (const item of legacy) {
          this.importLegacyItem(tx, environmentId, item, assets.get(item.id) ?? null);
        }
        record?.(tx, screenshots);
        tx.markDirty();
      });
      const imported = legacy.filter((item) => !before.has(item.id)).length;
      if (imported > 0) this.ctx.metrics.recordMigrationItems(imported);
      return imported;
    } finally {
      this.ctx.releaseAssets(held);
    }
  }

  private async migrateDraft(
    store: WebAnnotationEnvironmentStore,
    environment: WebAnnotationHostEnvironment,
    draft: WebAnnotationHostComposeDraft,
    legacy: LegacyBrowserAnnotation[],
    ownership: ManifestMigrationOwnership,
    host: ReturnType<WebAnnotationMigration["migrationHost"]>,
  ): Promise<void> {
    const environmentId = store.environmentId;
    const deferred = ownership.pendingDispatch !== false;
    let recordedScreenshots: ManifestMigrationScreenshot[] = [];
    await this.importLegacy(store, environment, legacy, (tx, screenshots) => {
      recordedScreenshots = screenshots;
      const previous = tx.manifest.migration.drafts[draft.draftKey];
      tx.manifest.migration.drafts[draft.draftKey] = {
        state: deferred ? "deferred" : "imported",
        sourceRevision: draft.revision,
        legacyIds: legacy.map((item) => item.id),
        ...(previous?.backup ? { backup: previous.backup } : {}),
        screenshots,
        ownership,
        updatedAt: tx.now,
      };
      tx.manifest.migration.completedAt = null;
    });
    this.ctx.metrics.recordMigration(deferred ? "deferred" : "imported");
    if (deferred) return;

    // Private, environment-scoped backup of the exact source before cleanup.
    const backupDirectory = join(store.dir, "migration-backups");
    await mkdir(backupDirectory, { recursive: true, mode: 0o700 });
    const backup = `${sha(draft.draftKey).slice(0, 32)}-${draft.revision}.json`;
    await writeDurable(join(backupDirectory, backup), JSON.stringify(draft));

    const current = await host.getComposeDraft(draft.draftKey);
    if (
      !current ||
      current.revision !== draft.revision ||
      current.ownerType !== "environment" ||
      current.ownerId !== environmentId
    ) {
      this.ctx.metrics.recordMigration("conflict");
      return; // Changed concurrently: leave it; the next pass retries.
    }
    const mapping = new Map<string, string>();
    for (const item of legacy) {
      const imported = store.manifest.migration.imports[item.id];
      if (imported) mapping.set(item.id, imported.annotationId);
    }
    if (mapping.size !== legacy.length)
      throw new WebAnnotationServiceError("Incomplete migration receipt");
    if (
      this.ownershipOf(
        draft.draftKey,
        environmentId,
        await this.nativeOwnership(host, environmentId),
      ).pendingDispatch !== false
    )
      return;
    let saved: WebAnnotationHostComposeDraft;
    try {
      saved = await host.saveComposeDraft(
        draft.draftKey,
        "environment",
        environmentId,
        replaceLegacyBrowserAnnotations(current.value, mapping),
        current.revision,
      );
    } catch {
      this.ctx.metrics.recordMigration("conflict");
      return; // Revision conflict or write failure: the import receipt stays.
    }
    await store.mutate((tx) => {
      tx.markEssential();
      tx.manifest.migration.drafts[draft.draftKey] = {
        state: "cleaned",
        sourceRevision: saved.revision,
        legacyIds: Array.from(mapping.keys()),
        backup,
        screenshots: recordedScreenshots,
        ownership,
        updatedAt: tx.now,
      };
      tx.markDirty();
    });
    this.ctx.metrics.recordMigration("cleaned");
  }

  /** Commit one legacy note: new thread, or new variant in an existing one. */
  private importLegacyItem(
    tx: WebAnnotationTransaction,
    environmentId: string,
    item: LegacyBrowserAnnotation,
    assetId: string | null,
  ): void {
    const variant = sha(stableStringify({ text: item.text, comment: item.comment }));
    const captureVariant = sha(item.text);
    const comment = item.comment.replace(/\r\n?/g, "\n").trim();
    const writeLegacyCapture = (annotationId: string, revision: number) =>
      this.threads.writeCapture(tx, {
        annotationId,
        revision,
        producer: "legacy-import",
        producerSource: "backend",
        capturedAt: tx.now,
        documentGeneration: null,
        page: {
          service: { kind: "unknown" },
          route: "/",
          displayUrl: "",
          title: "",
          requiresNavigation: true,
        },
        target: {
          kind: "legacy-unresolved",
          label: "Imported browser note",
          referenceText: item.text,
        },
        geometry: null,
        evidence: null,
        assetIds: assetId ? [assetId] : [],
        redaction: { ...EMPTY_WEB_ANNOTATION_REDACTION },
        // Only a screenshot that existed and could not be read is missing
        // evidence; a note that never had one is text-only legacy evidence.
        state: item.screenshotPath && !assetId ? "missing" : "stale",
        stateReason: assetId
          ? "Imported from a legacy chat draft; reselect the element to refresh"
          : item.screenshotPath
            ? "The legacy screenshot could not be imported"
            : "Imported from a legacy chat draft without a screenshot; reselect the element to refresh",
      });
    const imported = tx.manifest.migration.imports[item.id];
    if (!imported) {
      this.threads.assertAnnotationCapacity(tx.manifest);
      const annotationId = legacyAnnotationId(environmentId, item.id);
      const capture = writeLegacyCapture(annotationId, 1);
      const annotation: WebAnnotation = {
        id: annotationId,
        environmentId,
        schemaVersion: WEB_ANNOTATION_SCHEMA_VERSION,
        metadataRevision: 1,
        contentRevision: 1,
        createdAt: tx.now,
        updatedAt: tx.now,
        lastActivityAt: tx.now,
        page: capture.page,
        currentCaptureId: capture.id,
        captureRevision: 1,
        title: legacyTitle(environmentId, item.id),
        targetKind: "legacy-unresolved",
        targetLabel: "Imported browser note",
        state: "open",
        hidden: false,
        defaultDestination: null,
        resolution: null,
        activeRequestId: null,
        requestIds: [],
        entryCount: 0,
        entryBytes: 0,
        lastSequence: 0,
        // Page-origin comments are never promoted to host intent.
        latestIntent: null,
        thumbnailAssetId: assetId,
        imported: true,
      };
      tx.manifest.annotations[annotationId] = annotation;
      this.threads.appendEntry(tx, annotation, {
        provenance: "system",
        kind: "lifecycle",
        body: null,
        lifecycle: { event: "imported" },
        captureId: capture.id,
        force: true,
      });
      if (comment) {
        this.threads.appendEntry(tx, annotation, {
          provenance: "legacy-page-comment",
          kind: "legacy-comment",
          body: comment,
          captureId: capture.id,
          legacyVariantCount: 1,
          force: true,
        });
      }
      tx.manifest.migration.imports[item.id] = {
        annotationId,
        variants: [variant],
        captureVariants: [captureVariant],
        importedAt: tx.now,
      };
      return;
    }
    // An archived thread continues elsewhere: new variants join the live
    // continuation instead of being dropped.
    let annotation = tx.manifest.annotations[imported.annotationId];
    for (let hops = 0; annotation?.archivedAt && annotation.continuationId && hops < 8; hops++) {
      annotation = tx.manifest.annotations[annotation.continuationId];
    }
    if (!annotation || annotation.state === "deleted" || annotation.archivedAt) {
      if (!imported.variants.includes(variant)) imported.variants.push(variant);
      if (!imported.captureVariants.includes(captureVariant))
        imported.captureVariants.push(captureVariant);
      return;
    }
    annotation = tx.edit("annotations", annotation.id)!;
    let captureId: string | null = null;
    if (!imported.captureVariants.includes(captureVariant)) {
      // Divergent evidence: retain it as a historical capture in the thread.
      const capture = writeLegacyCapture(
        annotation.id,
        this.threads.nextCaptureRevision(tx.manifest, annotation.id),
      );
      captureId = capture.id;
      imported.captureVariants.push(captureVariant);
      this.threads.appendEntry(tx, annotation, {
        provenance: "system",
        kind: "lifecycle",
        body: null,
        lifecycle: { event: "imported" },
        captureId,
        force: true,
      });
      this.threads.bumpMetadata(tx, annotation);
    }
    if (!imported.variants.includes(variant)) {
      imported.variants.push(variant);
      if (comment) {
        this.threads.appendEntry(tx, annotation, {
          provenance: "legacy-page-comment",
          kind: "legacy-comment",
          body: comment,
          ...(captureId ? { captureId } : {}),
          legacyVariantCount: imported.variants.length,
          force: true,
        });
      }
      this.threads.bumpMetadata(tx, annotation);
    }
  }

  /**
   * Compose-draft persistence hook (`save_compose_draft`): a client that does
   * not know about migration (or a dirty in-memory draft) can re-persist a
   * legacy browser note that already lives in a thread. Map each such copy
   * to its thread instead of letting it fan out again. Never throws: on any
   * failure the value is saved unchanged.
   */
  async mapMigratedComposeDraft(
    ownerType: string,
    ownerId: string,
    value: unknown,
  ): Promise<{ value: unknown; references: WebAnnotationMigratedReference[] }> {
    const unchanged = { value, references: [] as WebAnnotationMigratedReference[] };
    if (ownerType !== "environment" || !hasUnmigratedBrowserAnnotations(value)) return unchanged;
    try {
      const store = await this.ctx.env(ownerId);
      if (store.status === "unavailable") return unchanged;
      const manifest = store.manifest;
      const mapping = new Map<string, string>();
      const ambiguous = ambiguousIds(value);
      for (const item of extractLegacyBrowserAnnotations(value)) {
        if (ambiguous.has(item.id)) continue;
        const imported = manifest.migration.imports[item.id];
        if (
          imported?.variants.includes(
            sha(stableStringify({ text: item.text, comment: item.comment })),
          ) &&
          manifest.annotations[imported.annotationId]
        ) {
          mapping.set(item.id, imported.annotationId);
        }
      }
      if (mapping.size === 0) return unchanged;
      this.ctx.metrics.increment("migration_mapped_on_save", mapping.size);
      return {
        value: replaceLegacyBrowserAnnotations(value, mapping),
        references: Array.from(mapping, ([legacyId, annotationId]) => ({ legacyId, annotationId })),
      };
    } catch {
      return unchanged;
    }
  }

  /**
   * `web_annotations_reconcile_draft`: run a dirty in-memory compose draft
   * through the same idempotent import as server-side migration, without
   * touching persisted drafts. Returns the value with imported notes replaced
   * by migrated references; notes that could not be imported stay as they
   * were and are listed in `failed`.
   */
  async reconcileDraft(
    environmentId: string,
    value: unknown,
  ): Promise<WebAnnotationDraftReconciliation> {
    const store = await this.ctx.env(environmentId);
    const legacy = extractLegacyBrowserAnnotations(value);
    if (legacy.length === 0) return { value, references: [], imported: 0, failed: [] };
    const environment = await this.ctx.hostEnvironment(environmentId);
    if (!environment) throw new WebAnnotationServiceError("Environment not found");
    const failed = ambiguousIds(value);
    const batch = legacy.slice(0, RECONCILE_ITEMS).filter((item) => !failed.has(item.id));
    for (const item of legacy.slice(RECONCILE_ITEMS)) failed.add(item.id);
    let imported = 0;
    try {
      imported = await this.importLegacy(store, environment, batch);
    } catch (error) {
      log.warn("draft-reconcile.deferred", { code: errorOutcome(error) });
      for (const item of batch) failed.add(item.id);
    }
    const mapping = new Map<string, string>();
    for (const item of batch) {
      if (failed.has(item.id)) continue;
      const record = store.manifest.migration.imports[item.id];
      if (record) mapping.set(item.id, record.annotationId);
      else failed.add(item.id);
    }
    return {
      value: replaceLegacyBrowserAnnotations(value, mapping),
      references: Array.from(mapping, ([legacyId, annotationId]) => ({ legacyId, annotationId })),
      imported,
      failed: Array.from(failed),
    };
  }

  /**
   * Read a legacy screenshot through environment-contained paths only: a
   * local worktree (symlinks resolved and re-checked for containment) or the
   * container workspace via the existing bounded container reader.
   */
  async readLegacyScreenshot(
    environment: WebAnnotationHostEnvironment,
    path: string,
  ): Promise<ValidatedPng | null> {
    if (
      environment.environmentType === "local" ||
      (!environment.containerId && environment.worktreePath)
    ) {
      if (!environment.worktreePath) return null;
      const root = await realpath(environment.worktreePath);
      const candidate = isAbsolute(path) ? path : resolve(root, path);
      const real = await realpath(candidate);
      if (real !== root && !real.startsWith(root + sep)) return null;
      const info = await stat(real);
      if (!info.isFile() || info.size > WEB_ANNOTATION_LIMITS.imageBytes) return null;
      return validatePngBytes(await readFile(real));
    }
    if (!environment.containerId || !this.ctx.options.invoke) return null;
    const relative = path.startsWith("/workspace/") ? path.slice("/workspace/".length) : path;
    if (!isSafeRelativePath(relative)) return null;
    const data = await this.ctx.options.invoke("read_container_file_base64", {
      containerId: environment.containerId,
      filePath: relative,
    });
    return typeof data === "string" ? decodeBase64Png(data.trim()) : null;
  }
}

/**
 * Bounded, content-free operational metrics for web annotations.
 *
 * Series names are built only from closed vocabularies: command names from
 * the registry, request states and operations, error codes, storage scopes,
 * and fixed outcome words. Ids, text, URLs, selectors, paths, and raw error
 * messages are never recorded, so a snapshot can be exported as-is.
 */
import {
  WEB_ANNOTATION_METRIC_BUCKETS_MS,
  type WebAnnotation,
  type WebAnnotationAnchorResolution,
  type WebAnnotationDurationSummary,
  type WebAnnotationMetricsSnapshot,
  type WebAnnotationRequest,
} from "@orkestrator/protocol/web-annotations";
import type { WebAnnotationCommitObservation } from "./storage.js";

const MAX_SERIES = 512;

function segment(value: string): string {
  return value.replace(/[^a-z0-9_-]/gi, "_").slice(0, 64);
}

function sinceMs(from: string | null | undefined, to: string | null | undefined): number | null {
  if (!from || !to) return null;
  const start = Date.parse(from);
  const end = Date.parse(to);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : null;
}

export class WebAnnotationMetrics {
  private readonly counters = new Map<string, number>();
  private readonly durations = new Map<string, WebAnnotationDurationSummary>();
  private readonly gauges = new Map<string, number>();
  private droppedSeries = 0;

  private hasRoom(map: Map<string, unknown>, key: string): boolean {
    if (map.has(key)) return true;
    if (this.counters.size + this.durations.size + this.gauges.size >= MAX_SERIES) {
      this.droppedSeries++;
      return false;
    }
    return true;
  }

  increment(name: string, by = 1): void {
    if (!this.hasRoom(this.counters, name)) return;
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }

  observe(name: string, ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return;
    if (!this.hasRoom(this.durations, name)) return;
    const summary = this.durations.get(name) ?? {
      count: 0,
      totalMs: 0,
      maxMs: 0,
      buckets: Array.from({ length: WEB_ANNOTATION_METRIC_BUCKETS_MS.length + 1 }, () => 0),
    };
    summary.count++;
    summary.totalMs += ms;
    summary.maxMs = Math.max(summary.maxMs, ms);
    let bucket = WEB_ANNOTATION_METRIC_BUCKETS_MS.findIndex((bound) => ms <= bound);
    if (bucket < 0) bucket = WEB_ANNOTATION_METRIC_BUCKETS_MS.length;
    for (let index = bucket; index < summary.buckets.length; index++) summary.buckets[index]!++;
    this.durations.set(name, summary);
  }

  gauge(name: string, value: number): void {
    if (!Number.isFinite(value)) return;
    if (!this.hasRoom(this.gauges, name)) return;
    this.gauges.set(name, value);
  }

  /** One public command call; `outcome` is `ok` or a typed error code. */
  recordCommand(command: string, outcome: string, ms: number): void {
    this.increment(`commands|command=${segment(command)}|outcome=${segment(outcome)}`);
    this.observe(`command_ms|command=${segment(command)}`, ms);
  }

  /** Captures offered to create/replace/result-capture, accepted or rejected by reason. */
  recordCapture(kind: "create" | "replace" | "result", outcome: string): void {
    this.increment(`captures|kind=${kind}|outcome=${segment(outcome)}`);
  }

  /**
   * Shared-component requests sent (to-do 8339, retired), by framing source and note
   * count bucket. Never a path or component name.
   */
  recordSharedComponentRequest(source: "source-hint" | "user", notes: number): void {
    const bucket = notes <= 2 ? "2" : notes <= 5 ? "3-5" : notes <= 10 ? "6-10" : "11-20";
    this.increment(`shared_component_requests|source=${source}|notes=${bucket}`);
  }

  recordChanges(resetRequired: boolean): void {
    this.increment(`changes|result=${resetRequired ? "reset" : "delta"}`);
  }

  recordGc(
    result: { removedAssets: number; removedFiles: number; removedEvidence: number },
    ms: number,
  ): void {
    this.increment("gc_runs");
    this.increment("gc_removed_assets", result.removedAssets);
    this.increment("gc_removed_files", result.removedFiles);
    this.increment("gc_removed_evidence", result.removedEvidence);
    this.observe("gc_ms", ms);
  }

  recordMigration(
    outcome: "imported" | "cleaned" | "deferred" | "failed" | "conflict",
    count = 1,
  ): void {
    this.increment(`migration_drafts|outcome=${outcome}`, count);
  }

  recordMigrationItems(count: number): void {
    this.increment("migration_items_imported", count);
  }

  /** Storage commit latency/size and request lifecycle facts derived from it. */
  observeCommit(observation: WebAnnotationCommitObservation): void {
    this.increment(`storage_commits|scope=${observation.scope}`);
    this.observe(`storage_commit_ms|scope=${observation.scope}`, observation.durationMs);
    this.gauge(`storage_index_bytes|scope=${observation.scope}`, observation.indexBytes);
    if (observation.records > 0) {
      this.increment(`storage_records_written|scope=${observation.scope}`, observation.records);
    }
    // CPU bound of the commit: rows serialized, and collections shallow-copied.
    // Both follow the rows a commit changed, not the size of the environment.
    this.increment(
      `storage_rows_serialized|scope=${observation.scope}`,
      observation.rowsSerialized,
    );
    this.gauge(
      `storage_commit_rows_serialized|scope=${observation.scope}`,
      observation.rowsSerialized,
    );
    this.gauge(
      `storage_commit_collections_copied|scope=${observation.scope}`,
      observation.collectionsCopied,
    );
    for (const requestId of observation.requestIds) {
      const before = observation.previous.requests[requestId];
      const after = observation.next.requests[requestId];
      if (!after) continue;
      this.observeRequest(before, after);
    }
    for (const annotationId of observation.annotationIds ?? []) {
      const before = observation.previous.annotations[annotationId];
      const after = observation.next.annotations[annotationId];
      if (!before || !after) continue;
      this.observeAnnotation(before, after, observation.next.requests);
    }
  }

  /**
   * Anchor resolution outcome of an original target re-resolved on the
   * current page for a result capture (the backend's only view of anchor
   * resolution; pins resolve on the desktop and count there).
   */
  recordTargetResolution(resolution: WebAnnotationAnchorResolution): void {
    this.increment(
      `anchor_resolutions|source=result-capture|state=${segment(resolution.state)}|rule=${segment(resolution.rule)}`,
    );
  }

  /** Acceptance and reopening, derived from committed annotation rows. */
  private observeAnnotation(
    before: WebAnnotation,
    after: WebAnnotation,
    requests: Readonly<Record<string, WebAnnotationRequest>>,
  ): void {
    if (before.state === "resolved" && after.state === "open") {
      this.increment("annotations_reopened");
    }
    if (before.state !== "resolved" && after.state === "resolved" && after.resolution) {
      const request = after.resolution.requestId ? requests[after.resolution.requestId] : undefined;
      if (request) {
        // From sending the request to the human accepting its result.
        const ms = sinceMs(request.createdAt, after.resolution.acceptedAt);
        if (ms !== null) {
          this.observe(`acceptance_ms|source=request|operation=${segment(request.operation)}`, ms);
        }
      } else {
        // Resolved without a request: from the note's creation.
        const ms = sinceMs(after.createdAt, after.resolution.acceptedAt);
        if (ms !== null) this.observe("acceptance_ms|source=note", ms);
      }
    }
  }

  private observeRequest(
    before: WebAnnotationRequest | undefined,
    after: WebAnnotationRequest,
  ): void {
    const operation = segment(after.operation);
    if (!before) {
      this.increment(`requests_created|operation=${operation}`);
      // Evidence the brief budget left out, or that the capture never had.
      // Section names are a closed vocabulary.
      for (const item of after.evidence.items) {
        for (const section of item.omitted) {
          this.increment(`evidence_omitted|section=${segment(section)}`);
        }
        for (const section of item.unavailable) {
          this.increment(`evidence_unavailable|section=${segment(section)}`);
        }
      }
      return;
    }
    if (!before.turnOutcome && after.turnOutcome) {
      // Which providers still settle without a known outcome.
      this.increment(
        `request_turn_outcomes|agent=${segment(after.destination.agent)}|operation=${operation}|outcome=${segment(after.turnOutcome)}`,
      );
    }
    if (before.state !== after.state) {
      this.increment(
        `request_transitions|from=${segment(before.state)}|to=${segment(after.state)}`,
      );
    }
    if (before.blockedReason !== after.blockedReason && after.blockedReason) {
      this.increment(`queue_holds|reason=${segment(after.blockedReason)}`);
    }
    if (!before.queueReceiptAt && after.queueReceiptAt) {
      const ms = sinceMs(after.enqueueIntentAt, after.queueReceiptAt);
      if (ms !== null) this.observe(`request_enqueue_ms|operation=${operation}`, ms);
    }
    if (!before.dispatchConfirmedAt && after.dispatchConfirmedAt) {
      const ms = sinceMs(after.enqueueIntentAt, after.dispatchConfirmedAt);
      if (ms !== null) this.observe(`request_dispatch_ms|operation=${operation}`, ms);
    }
    if (!before.settledAt && after.settledAt) {
      const ms = sinceMs(after.createdAt, after.settledAt);
      if (ms !== null) {
        this.observe(
          `request_duration_ms|operation=${operation}|state=${segment(after.state)}`,
          ms,
        );
      }
    }
    if (before.state !== "unconfirmed" && after.state === "unconfirmed") {
      this.increment("requests_unconfirmed");
    }
  }

  snapshot(): WebAnnotationMetricsSnapshot {
    return {
      counters: Object.fromEntries(this.counters),
      durations: Object.fromEntries(
        Array.from(this.durations, ([key, value]) => [
          key,
          { ...value, buckets: [...value.buckets] },
        ]),
      ),
      gauges: Object.fromEntries(this.gauges),
      droppedSeries: this.droppedSeries,
    };
  }
}

import type { BuildPipeline, PipelineSession } from "@orkestrator/protocol/build-pipeline";
import type {
  TranscriptCommitInput,
  TranscriptCommitResult,
  TranscriptRead,
  TranscriptReadWindow,
} from "./transcript-store.js";
import { structuredRequestIdFromMessages } from "./transcripts.js";
import {
  measuredTranscriptFingerprint,
  normalizeTranscriptFingerprint,
  transcriptFingerprint,
} from "./service-helpers.js";
import type { KnownProgressSource, ProgressSample } from "../native-agent/index.js";
import type { TranscriptSummaryState } from "./transcript-bounded-refresh.js";
import { createLogger } from "@orkestrator/protocol/logger";

const log = createLogger("build-pipeline");

/** Storage surface the supervisor's transcript checkpoints need. */
export interface BuildPipelineTranscriptStorage {
  commitBuildPipelineTranscript(input: TranscriptCommitInput): Promise<TranscriptCommitResult>;
  readBuildPipelineTranscript(
    pipelineId: string,
    session: Pick<PipelineSession, "sessionKey" | "transcript" | "messages" | "messageRevision">,
    window?: TranscriptReadWindow,
  ): Promise<TranscriptRead>;
}

interface PendingTranscript {
  sdkSessionId: string;
  messages: readonly unknown[];
  fingerprint: string;
}

/**
 * The progress probe a whole read was gated on, and that read's fingerprint.
 * The probe was taken first, so the read is at least as new as the probe.
 */
interface ProbeBaseline {
  sample: ProgressSample;
  fingerprint: string;
  /** The read itself, kept for a bounded refresh; see {@link RetainedTranscriptCopy}. */
  copy?: RetainedTranscriptCopy;
}

/**
 * The whole (or spliced) copy a probe baseline's fingerprint describes, and
 * what its summary probe certified, so the next moved boundary can read only
 * the newest rows (`transcript-bounded-refresh.ts`). Held only for providers
 * whose probe is a positioned summary.
 */
export interface RetainedTranscriptCopy {
  messages: readonly unknown[];
  /** Serialized length (UTF-16 code units) of `messages`, the size bound's measure. */
  size: number;
  state: TranscriptSummaryState;
}

/**
 * Newest provider transcripts observed since their last durable checkpoint.
 *
 * Bounded by the number of sessions that changed since their last checkpoint,
 * which is at most the running sessions; the cap only guards pathological
 * fan-in. An evicted entry is not lost: the committed fingerprint still
 * differs from the provider, so the next observation re-detects the change.
 */
const MAX_PENDING_TRANSCRIPTS = 256;
/** Probe baselines are a few hundred bytes each; the cap only guards fan-in. */
const MAX_PROBE_BASELINES = 256;
/**
 * Bounds on retained copies. A copy is the array the pending checkpoint
 * already holds until it is saved, so while a save is due it costs nothing
 * extra; after it, at most this much stays reachable. Over a bound the oldest
 * baselines lose their copy (never the baseline): their next moved boundary
 * reads the whole transcript, as before.
 */
const MAX_RETAINED_COPY_SIZE = 16 * 1024 * 1024;
const MAX_RETAINED_COPIES_SIZE = 64 * 1024 * 1024;
const MAX_RETAINED_COPIES = 32;
/** Stored messages scanned when a legacy session's request identity must be recovered. */
const RECOVERY_TAIL_MESSAGES = 64;

export interface TranscriptCheckpoint {
  /**
   * Drops the pending copies this checkpoint staged, once the control record
   * referencing them is durable. A copy whose manifest the control write
   * refused is dropped too: that write restored the session's previous
   * fingerprint, so the next observation re-detects the change.
   */
  settle(): void;
}

/**
 * Checkpoints build-pipeline display transcripts ahead of the control record.
 *
 * The supervisor observes provider transcripts every tick but keeps them here
 * rather than on the snapshot it saves. At the save boundary, `prepare`
 * stages every changed transcript (chunk files written and fsynced, manifest
 * held in memory) and stamps the session with its new reference; the control
 * write that follows commits those manifests in its own transaction, so the
 * control record only ever points at committed data. A checkpoint that fails
 * — here, or when its manifest is refused inside that transaction — leaves the
 * previous reference in place and never blocks the control write: phase
 * transitions, queues, leases and dispatch evidence do not depend on display
 * data. Structured results never came from the display transcript and keep
 * their own durable path.
 */
export class BuildPipelineTranscriptCheckpoints {
  private readonly pending = new Map<string, PendingTranscript>();

  /**
   * Lets a pass skip the whole-transcript read when a bounded progress probe
   * shows the provider has not moved since the copy readers already have.
   * In memory only: after a restart the first pass reads the whole transcript.
   */
  private readonly probes = new Map<string, ProbeBaseline>();
  private retainedCopies = 0;
  private retainedSize = 0;

  constructor(private readonly storage: BuildPipelineTranscriptStorage) {}

  private key(session: Pick<PipelineSession, "sessionKey" | "sdkSessionId">): string {
    return `${session.sessionKey}\0${session.sdkSessionId}`;
  }

  /** The fingerprint of the committed transcript (legacy forms normalized). */
  committedFingerprint(session: PipelineSession): string | undefined {
    return (
      normalizeTranscriptFingerprint(session.messagesFingerprint) ??
      (Array.isArray(session.messages) ? transcriptFingerprint(session.messages) : undefined)
    );
  }

  /**
   * Records the provider's current transcript. Returns whether it differs from
   * the committed copy — the same "changed since persisted" signal the throttle
   * and stall clock have always used.
   *
   * `probe` is the progress sample taken just before this read. It becomes the
   * baseline that {@link matchesProbe} compares later probes against.
   * `state`, what that probe certified when it was a positioned summary,
   * keeps `messages` as the baseline's copy for a bounded refresh.
   */
  observe(
    session: PipelineSession,
    messages: readonly unknown[],
    probe?: ProgressSample,
    state?: TranscriptSummaryState,
  ): boolean {
    const { fingerprint, serializedLength } = measuredTranscriptFingerprint(messages);
    const key = this.key(session);
    if (probe) {
      this.deleteBaseline(key);
      const copy =
        state && serializedLength <= MAX_RETAINED_COPY_SIZE
          ? { messages, size: serializedLength, state }
          : undefined;
      this.probes.set(key, { sample: probe, fingerprint, ...(copy ? { copy } : {}) });
      if (copy) {
        this.retainedCopies += 1;
        this.retainedSize += copy.size;
      }
      while (this.probes.size > MAX_PROBE_BASELINES) {
        const oldest = this.probes.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.deleteBaseline(oldest);
      }
      this.boundRetainedCopies();
    }
    if (fingerprint === this.committedFingerprint(session)) {
      this.pending.delete(key);
      return false;
    }
    this.pending.delete(key);
    this.pending.set(key, { sdkSessionId: session.sdkSessionId, messages, fingerprint });
    while (this.pending.size > MAX_PENDING_TRANSCRIPTS) {
      const oldest = this.pending.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.pending.delete(oldest);
    }
    return true;
  }

  /** The copy the baseline probe's fingerprint describes, when one is retained. */
  retainedCopy(session: PipelineSession): RetainedTranscriptCopy | undefined {
    return this.probes.get(this.key(session))?.copy;
  }

  /** Content-free size of the retained copies, for tests and measurement. */
  retainedCopyStats(): { copies: number; size: number } {
    return { copies: this.retainedCopies, size: this.retainedSize };
  }

  private deleteBaseline(key: string): void {
    const copy = this.probes.get(key)?.copy;
    if (copy) {
      this.retainedCopies -= 1;
      this.retainedSize -= copy.size;
    }
    this.probes.delete(key);
  }

  private boundRetainedCopies(): void {
    if (
      this.retainedCopies <= MAX_RETAINED_COPIES &&
      this.retainedSize <= MAX_RETAINED_COPIES_SIZE
    ) {
      return;
    }
    for (const [key, baseline] of this.probes) {
      if (
        this.retainedCopies <= MAX_RETAINED_COPIES &&
        this.retainedSize <= MAX_RETAINED_COPIES_SIZE
      ) {
        return;
      }
      if (!baseline.copy) continue;
      this.retainedCopies -= 1;
      this.retainedSize -= baseline.copy.size;
      const { copy: _dropped, ...rest } = baseline;
      this.probes.set(key, rest);
    }
  }

  /** The source of the baseline probe, for a conditional (`unchanged`) probe read. */
  knownProbe(session: PipelineSession): KnownProgressSource | undefined {
    const baseline = this.probes.get(this.key(session));
    const sourceToken = baseline?.sample.sourceToken;
    return baseline && sourceToken && baseline.sample.historyRevisionsTracked
      ? { sourceToken, digest: baseline.sample.digest, historyRevisionsTracked: true }
      : undefined;
  }

  /**
   * Whether `sample` shows the provider has not moved since the committed copy.
   *
   * True only for a representation that tracks pre-window revisions, when
   * the sample's digest equals the baseline probe's and the
   * committed transcript is still the whole read that probe gated. A read that
   * was observed but never committed (a throttled or failed save) leaves the
   * committed fingerprint behind, so the next probe re-reads instead of
   * trusting a copy readers do not have. A match adopts the sample's source
   * token, so usage or title churn that moves the token without moving the
   * transcript is answered `unchanged` from then on.
   */
  matchesProbe(session: PipelineSession, sample: ProgressSample): boolean {
    const key = this.key(session);
    const baseline = this.probes.get(key);
    if (
      !baseline ||
      !baseline.sample.historyRevisionsTracked ||
      !sample.historyRevisionsTracked ||
      baseline.sample.digest !== sample.digest ||
      baseline.fingerprint !== this.committedFingerprint(session)
    ) {
      return false;
    }
    if (sample.sourceToken !== baseline.sample.sourceToken) {
      this.probes.set(key, { ...baseline, sample });
    }
    return true;
  }

  /** Newest observed body for a session, when it is newer than the committed one. */
  pendingMessages(session: PipelineSession): readonly unknown[] | undefined {
    return this.pending.get(this.key(session))?.messages;
  }

  /**
   * Request identity for a legacy session that predates `structuredRequestId`,
   * from the newest observed transcript, the unmigrated inline array, or a
   * bounded tail of the stored transcript — in that order. Callers consult
   * the persisted `legacyStructuredRequestId` first; this is only the fallback
   * for a session whose transcript has not been checkpointed with it yet.
   */
  async recoverStructuredRequestId(
    pipelineId: string,
    session: PipelineSession,
  ): Promise<string | undefined> {
    const observed =
      structuredRequestIdFromMessages(this.pendingMessages(session)) ??
      structuredRequestIdFromMessages(session.messages);
    if (observed || !session.transcript) return observed;
    const count = session.transcript.messageCount;
    const tail = await this.storage.readBuildPipelineTranscript(pipelineId, session, {
      fromIndex: Math.max(0, count - RECOVERY_TAIL_MESSAGES),
    });
    return tail.status === "found" ? structuredRequestIdFromMessages(tail.messages) : undefined;
  }

  forget(sessions: readonly Pick<PipelineSession, "sessionKey" | "sdkSessionId">[]): void {
    for (const session of sessions) {
      this.pending.delete(this.key(session));
      this.deleteBaseline(this.key(session));
    }
  }

  /**
   * Stages pending and legacy inline transcripts for `pipeline` and points its
   * sessions at them. Must run before the control record is written; that
   * write commits them.
   */
  async prepare(pipeline: BuildPipeline): Promise<TranscriptCheckpoint> {
    const committed: Array<[string, PendingTranscript]> = [];
    for (const session of pipeline.sessions) {
      const key = this.key(session);
      const pending = this.pending.get(key);
      // Before the body leaves the snapshot, persist the one semantic fact a
      // legacy verification session used to recover from it.
      if (
        session.phase === "verify" &&
        session.structuredRequestId === undefined &&
        session.legacyStructuredRequestId === undefined
      ) {
        const recovered =
          structuredRequestIdFromMessages(pending?.messages) ??
          structuredRequestIdFromMessages(session.messages);
        if (recovered) session.legacyStructuredRequestId = recovered;
      }
      if (pending) {
        if (pending.fingerprint === this.committedFingerprint(session) && session.transcript) {
          committed.push([key, pending]);
          delete session.messages;
          continue;
        }
        const result = await this.commit(pipeline, session, pending.messages, pending.fingerprint);
        if (result.status === "staged") {
          this.apply(session, result);
          committed.push([key, pending]);
        } else {
          // Explicit, content-free state: the referenced transcript is behind
          // the provider's. Identifiers only in the log, never transcript text.
          session.transcriptCheckpointError = result.reason.slice(0, 128);
          log.warn("checkpoint.deferred", { pipelineId: pipeline.id, reason: result.reason });
        }
        continue;
      }
      if (!Array.isArray(session.messages)) continue;
      // Legacy record read before migration: move its inline body now so the
      // control record this save writes no longer carries it.
      if (session.messages.length === 0 && !session.transcript) {
        delete session.messages;
        continue;
      }
      const messages = session.messages;
      const result = await this.commit(
        pipeline,
        session,
        messages,
        this.committedFingerprint(session) ?? transcriptFingerprint(messages),
        Math.max(session.messageRevision ?? 0, 1),
      );
      if (result.status === "staged") {
        this.apply(session, result);
      } else {
        // Keep the inline body: the legacy format stays readable and bounded
        // by the old snapshot limit until the move succeeds.
        log.warn("legacy-transcript.deferred", { pipelineId: pipeline.id, reason: result.reason });
      }
    }
    return {
      settle: () => {
        for (const [key, entry] of committed) {
          if (this.pending.get(key) === entry) this.pending.delete(key);
        }
      },
    };
  }

  private async commit(
    pipeline: BuildPipeline,
    session: PipelineSession,
    messages: readonly unknown[],
    fingerprint: string,
    revision = (session.messageRevision ?? 0) + 1,
  ): Promise<TranscriptCommitResult> {
    try {
      return await this.storage.commitBuildPipelineTranscript({
        pipelineId: pipeline.id,
        sessionKey: session.sessionKey,
        sdkSessionId: session.sdkSessionId,
        messages,
        revision,
        fingerprint,
      });
    } catch (error) {
      // Filesystem errors carry paths; report only a content-free code.
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      return {
        status: "rejected",
        reason: typeof code === "string" ? `commit-failed:${code}` : "commit-failed",
      };
    }
  }

  private apply(
    session: PipelineSession,
    result: Extract<TranscriptCommitResult, { status: "staged" }>,
  ): void {
    session.transcript = result.reference;
    session.messageRevision = result.reference.revision;
    session.messagesFingerprint = result.fingerprint;
    delete session.messages;
    delete session.transcriptCheckpointError;
  }

  /**
   * Bounded, explicit transcript input for consumers that need message bodies
   * (the address-issues handoff): the first message plus the newest
   * `tailMessages`, from the newest observed copy when one is pending, else
   * the committed transcript. Never reads more than those two windows.
   */
  async window(
    pipelineId: string,
    session: PipelineSession,
    tailMessages: number,
  ): Promise<{ entries: Array<{ index: number; message: unknown }>; total: number }> {
    const pending = this.pendingMessages(session);
    if (pending) return windowOf(pending, tailMessages);
    const head = await this.storage.readBuildPipelineTranscript(pipelineId, session, {
      fromIndex: 0,
      toIndex: 1,
    });
    if (head.status !== "found") return { entries: [], total: 0 };
    const total = head.messageCount;
    const tailStart = Math.max(1, total - tailMessages);
    const tail =
      tailStart < total
        ? await this.storage.readBuildPipelineTranscript(pipelineId, session, {
            fromIndex: tailStart,
            toIndex: total,
          })
        : null;
    const entries = head.messages.map((message, offset) => ({
      index: head.startIndex + offset,
      message,
    }));
    if (tail?.status === "found") {
      entries.push(
        ...tail.messages.map((message, offset) => ({ index: tail.startIndex + offset, message })),
      );
    }
    return { entries, total };
  }
}

function windowOf(
  messages: readonly unknown[],
  tailMessages: number,
): { entries: Array<{ index: number; message: unknown }>; total: number } {
  const total = messages.length;
  const tailStart = Math.max(1, total - tailMessages);
  const entries: Array<{ index: number; message: unknown }> = [];
  if (total > 0) entries.push({ index: 0, message: messages[0] });
  for (let index = tailStart; index < total; index += 1) {
    entries.push({ index, message: messages[index] });
  }
  return { entries, total };
}

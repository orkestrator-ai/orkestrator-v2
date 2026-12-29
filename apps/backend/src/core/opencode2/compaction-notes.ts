/**
 * The project notes an OpenCode session is given after a compaction
 * (`@orkestrator/protocol/compaction-notes`).
 *
 * OpenCode takes a `synthetic` message: the model reads it, nobody typed it.
 * With `delivery: "steer"` and `resume: false` it waits in the session's inbox
 * for the next step boundary of the run, or for the next run, and starts none
 * itself (observed on 2.6.6). It is posted when the compaction starts, so it
 * is normally there before the first request after it. Posted when the
 * compaction ends it would come one request late, and a run that was about to
 * finish would take one more step for it.
 *
 * One that a stopped or failed run left waiting goes to the next run, ahead of
 * its prompt. When the notes changed in between it would pass for the current
 * text, so it is withdrawn before that prompt.
 *
 * What was given is read back from the history, so it survives a restart of
 * the backend.
 */
import {
  CompactionNotesHolder,
  type CompactionNotes,
  type CompactionNotesGiven,
} from "@orkestrator/protocol/compaction-notes";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { asRecord } from "../agent-provider-runtime.js";
import type { OpenCode2Client } from "./client.js";
import type { OpenCode2Event } from "./events.js";
import { mintOpenCode2InputId } from "./steer.js";
import type { OpenCode2InboxItem, OpenCode2Message } from "./types.js";

const log = createLogger("native-agent.opencode2");

/** A prompt never waits longer than this for obsolete notes to be withdrawn. */
const WITHDRAW_TIMEOUT_MS = 5_000;

/** The notes revision a row or inbox item of ours carries; undefined for any other. */
export function openCode2NotesRevision(metadata: unknown): number | undefined {
  const revision = asRecord(asRecord(metadata)?.orkestrator)?.projectNotes;
  return typeof revision === "number" && Number.isSafeInteger(revision) ? revision : undefined;
}

/** What a compaction or a staged Undo changes; see `OpenCode2Provider.contextGeneration`. */
export function openCode2ContextGeneration(
  rows: readonly OpenCode2Message[],
  revertMessageId: string | undefined,
): { generation: string; compactionIndex: number } {
  const compactionIndex = rows.findLastIndex(
    (row) => row.type === "compaction" && (row as { status?: unknown }).status !== "failed",
  );
  return {
    generation: `${rows[compactionIndex]?.id ?? "none"}:${revertMessageId ?? "none"}`,
    compactionIndex,
  };
}

/** The notes the current context holds since its last compaction, delivered or about to be. */
export function openCode2NotesGiven(
  rows: readonly OpenCode2Message[],
  inbox: readonly OpenCode2InboxItem[],
  revertMessageId: string | undefined,
): CompactionNotesGiven | undefined {
  const { generation, compactionIndex } = openCode2ContextGeneration(rows, revertMessageId);
  const revision = [
    ...rows.slice(compactionIndex + 1).map((row) => openCode2NotesRevision(row.metadata)),
    ...inbox.map((item) => openCode2NotesRevision(item.payload?.metadata)),
  ].findLast((found) => found !== undefined);
  return revision === undefined ? undefined : { revision, contextGeneration: generation };
}

export class OpenCode2CompactionNotes {
  private readonly holder = new CompactionNotesHolder();
  /** Sessions whose current run has begun a step: a manual compaction in one is mid-turn. */
  private readonly stepping = new Set<string>();
  /**
   * The input posted for a compaction that has not completed. A compaction
   * OpenCode tries again posts no second one; once a step has begun, the run
   * has taken it, and the next compaction needs its own.
   */
  private readonly outstanding = new Map<string, string>();

  constructor(
    private readonly client: Pick<OpenCode2Client, "addSynthetic" | "listInbox" | "withdrawInput">,
    private readonly now: () => number,
  ) {}

  hold(sessionId: string, notes: CompactionNotes | null): void {
    this.holder.hold(sessionId, notes);
  }

  /** Follow one event of a registered session. Never waits: the event reader calls it. */
  observe(sessionId: string, event: OpenCode2Event): void {
    if (event.type.startsWith("session.execution.")) {
      this.stepping.delete(sessionId);
    } else if (event.type === "session.step.started") {
      this.stepping.add(sessionId);
      this.outstanding.delete(sessionId);
    } else if (event.type === "session.compaction.ended") {
      this.outstanding.delete(sessionId);
    } else if (event.type === "session.compaction.started") {
      // `/compact` on an idle session is no turn, and a message in the inbox
      // when it ends could begin one: the next prompt carries the notes.
      if (asRecord(event.data)?.reason === "auto" || this.stepping.has(sessionId)) {
        this.add(sessionId);
      }
    }
  }

  /**
   * Take back notes still waiting for a run that are not the current ones.
   * Called before a prompt, under the session's dispatch lock; starts no run.
   * Best effort: a prompt that follows a change says itself what holds now.
   */
  async withdrawObsolete(sessionId: string): Promise<void> {
    const current = this.holder.toldFor(sessionId);
    // Not a session whose notes are followed, or not known: leave it alone.
    if (current === undefined) return;
    const signal = AbortSignal.timeout(WITHDRAW_TIMEOUT_MS);
    const failed = (error: unknown) =>
      log.warn("project-notes.withdraw-failed", {
        error: formatLogError(error, { message: false, stack: false }),
      });
    const inbox = await this.client.listInbox(sessionId, signal).catch((error: unknown) => {
      failed(error);
      return [];
    });
    for (const item of inbox) {
      const revision = openCode2NotesRevision(item.payload?.metadata);
      if (revision === undefined || revision === current?.revision) continue;
      await this.client.withdrawInput(sessionId, item.id, signal).then(() => {
        if (this.outstanding.get(sessionId) === item.id) this.outstanding.delete(sessionId);
      }, failed);
    }
  }

  /** The event stream lost its place: a run seen stepping may be over. */
  desynced(): void {
    this.stepping.clear();
    this.outstanding.clear();
  }

  forget(sessionId: string): void {
    this.holder.forget(sessionId);
    this.stepping.delete(sessionId);
    this.outstanding.delete(sessionId);
  }

  private add(sessionId: string): void {
    const notes = this.holder.heldFor(sessionId);
    if (!notes || this.outstanding.has(sessionId)) return;
    const id = mintOpenCode2InputId(this.now());
    this.outstanding.set(sessionId, id);
    this.client
      .addSynthetic(sessionId, {
        id,
        text: notes.text,
        description: "Project notes",
        delivery: "steer",
        resume: false,
        metadata: { orkestrator: { projectNotes: notes.revision } },
      })
      .then(
        () => log.debug("project-notes.given-after-compaction", { revision: notes.revision }),
        (error: unknown) => {
          if (this.outstanding.get(sessionId) === id) this.outstanding.delete(sessionId);
          log.warn("project-notes.add-failed", {
            revision: notes.revision,
            error: formatLogError(error, { message: false, stack: false }),
          });
        },
      );
  }
}

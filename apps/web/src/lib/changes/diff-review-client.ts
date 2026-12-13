import type {
  ReviewMutation,
  ReviewSnapshot,
  GitApi,
} from "@orkestrator/protocol/contract/domains/git";
import { scopeBackendClient } from "@/lib/backend/client";
import { git } from "@/lib/node-scope/domains/git";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import type { DiffComment } from "@/stores/diffCommentsStore";

type Intent = Omit<
  Parameters<GitApi["changes_send_review"]>[0],
  "installationId" | "environmentId" | "expectedRevision"
>;

export const DIFF_REVIEW_CONFLICT =
  "The review changed. Check the latest comments before trying again.";

/** One ordered stream of local intents per node and environment. Only the
 * last confirmed snapshot supplies preconditions. Never replay a write after
 * a transport error. The next read resolves the outcome.
 *
 * Intents queued behind an optimistic write depend on it. When that write
 * loses a conflict, every intent queued so far for the same comment is
 * refused locally: the winner's revision must never authorize text, a
 * removal or a send the user chose against their own version. */
export class DiffReviewClient {
  private tail = Promise.resolve();
  private pending = 0;
  /** Sequence of the last queued intent. */
  private seq = 0;
  /** Comment id → last intent sequence its conflict invalidated. */
  private conflicts = new Map<string, number>();
  /** Intents queued up to this sequence predate an installation change. */
  private invalidBefore = 0;
  private dirty = false;
  private snapshot?: ReviewSnapshot;
  private api: GitApi;
  private watching = 0;
  private timer?: ReturnType<typeof setInterval>;
  constructor(
    private scope: NodeScope,
    private environmentId: string,
    private install: (snapshot: ReviewSnapshot) => void,
    private recover: (comment?: DiffComment) => void,
    private idle: () => void,
  ) {
    this.api = git(scopeBackendClient(scope));
  }
  stop() {
    clearInterval(this.timer);
    this.watching = 0;
  }
  observe() {
    if (++this.watching === 1) {
      this.refresh();
      this.timer = setInterval(() => this.refresh(), 3000);
    }
    return () => {
      if (this.watching > 0 && --this.watching === 0) {
        this.stop();
        if (!this.pending) this.idle();
      }
    };
  }
  private async read() {
    const result = await this.api.changes_get_review({ environmentId: this.environmentId });
    if (!result) throw new Error("Review unavailable");
    this.accept(result);
    return result;
  }
  private accept(snapshot: ReviewSnapshot) {
    if (!snapshot || !snapshot.installationId) throw new Error("Review node unavailable");
    if (this.snapshot && this.snapshot.installationId !== snapshot.installationId) {
      // The node re-minted its identity. Its review is authoritative, and
      // nothing queued against the previous identity may run against it.
      this.snapshot = snapshot;
      this.invalidBefore = this.seq;
      this.dirty = true;
      return;
    }
    if (!this.snapshot || snapshot.revision >= this.snapshot.revision) this.snapshot = snapshot;
  }
  /** Whether an intent queued at `seq` still stands for comment `id`. */
  private stands(seq: number, id: string) {
    return seq > this.invalidBefore && (this.conflicts.get(id) ?? 0) < seq;
  }
  private conflict(id: string) {
    this.conflicts.set(id, this.seq);
  }
  private run<T>(fn: () => Promise<T>) {
    const before = this.snapshot;
    this.pending++;
    const result = this.tail.then(fn).finally(() => {
      if (
        --this.pending === 0 &&
        this.snapshot &&
        (this.snapshot !== before || this.dirty) &&
        !this.scope.disposed
      ) {
        this.dirty = false;
        this.install(this.snapshot);
      }
      if (!this.pending) this.conflicts.clear();
      if (!this.pending && !this.watching) this.idle();
    });
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  /** Let a caller wait for its local mutations to finish reconciling. */
  settled() {
    return this.tail;
  }
  private refresh() {
    if (this.pending || this.scope.disposed) return;
    void this.run(async () => {
      const snapshot = this.snapshot;
      const answer = await this.api.changes_get_review({
        environmentId: this.environmentId,
        ...(snapshot
          ? { knownRevision: snapshot.revision, knownInstallationId: snapshot.installationId }
          : {}),
      });
      if (answer) this.accept(answer);
    }).catch(() => {});
  }
  private async target() {
    const { revision, installationId } = this.snapshot ?? (await this.read());
    return { environmentId: this.environmentId, installationId, expectedRevision: revision };
  }
  /**
   * `base` is the text the user saw at `mutation.revision` (edit and remove).
   * A confirmed snapshot with other text at that revision is a conflict.
   */
  save(mutation: ReviewMutation, comment?: DiffComment, base?: string) {
    if (this.pending >= 200) {
      this.recover(comment);
      return;
    }
    const seq = ++this.seq;
    this.dirty = true;
    void this.run(async () => {
      try {
        if (!this.stands(seq, mutation.id)) throw new Error(DIFF_REVIEW_CONFLICT);
        const target = await this.target();
        const sent = this.snapshot?.delivery;
        const confirmed = this.snapshot?.comments.find((c) => c.id === mutation.id);
        if (
          mutation.kind !== "add" &&
          base !== undefined &&
          confirmed?.revision === mutation.revision &&
          confirmed.body !== base
        )
          throw new Error(DIFF_REVIEW_CONFLICT);
        if (
          mutation.kind !== "add" &&
          sent?.state === "succeeded" &&
          sent.items.some(
            (i) =>
              i.id === mutation.id && "revision" in mutation && i.revision === mutation.revision,
          ) &&
          !confirmed
        ) {
          if (mutation.kind === "remove") return;
          if (comment)
            mutation = { kind: "add", id: comment.id, body: comment.body, anchor: comment.anchor };
        }
        this.accept(await this.api.changes_update_review({ ...target, mutation }));
      } catch {
        const latest = await this.read().catch(() => null);
        const current = latest?.comments.find((c) => c.id === mutation.id);
        if (
          !latest ||
          !this.stands(seq, mutation.id) ||
          (mutation.kind === "remove" ? current : current?.body !== mutation.body)
        ) {
          this.conflict(mutation.id);
          this.recover(comment);
        }
      }
    }).catch(() => {});
  }
  /** `expected` maps each sent comment to the text the user is sending. */
  send(intent: Intent, checkDestination: () => void, expected?: ReadonlyMap<string, string>) {
    const seq = ++this.seq;
    return this.run(async () => {
      checkDestination();
      if (intent.items.some((item) => !this.stands(seq, item.id)))
        throw new Error(DIFF_REVIEW_CONFLICT);
      const target = await this.target();
      if (
        expected &&
        intent.items.some((item) => {
          const confirmed = this.snapshot?.comments.find((c) => c.id === item.id);
          return (
            !confirmed ||
            confirmed.revision !== item.revision ||
            confirmed.body !== expected.get(item.id)
          );
        })
      )
        throw new Error(DIFF_REVIEW_CONFLICT);
      try {
        const result = await this.api.changes_send_review({ ...target, ...intent });
        this.accept(result);
        return result.delivery;
      } catch (error) {
        const latest = await this.read().catch(() => null);
        if (latest?.delivery?.requestId === intent.requestId) return latest.delivery;
        throw error;
      }
    });
  }
}

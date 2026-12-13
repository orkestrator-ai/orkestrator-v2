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

/** One ordered stream of local intents per node and environment. Only the
 * last confirmed snapshot supplies preconditions. Never replay a write after
 * a transport error. The next read resolves the outcome. */
export class DiffReviewClient {
  private tail = Promise.resolve();
  private pending = 0;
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
    if (
      !snapshot ||
      !snapshot.installationId ||
      (this.snapshot && this.snapshot.installationId !== snapshot.installationId)
    )
      throw new Error("Review node unavailable");
    if (!this.snapshot || snapshot.revision >= this.snapshot.revision) this.snapshot = snapshot;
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
  save(mutation: ReviewMutation, comment?: DiffComment) {
    if (this.pending >= 200) {
      this.recover(comment);
      return;
    }
    this.dirty = true;
    void this.run(async () => {
      try {
        const target = await this.target();
        const sent = this.snapshot?.delivery;
        if (
          mutation.kind !== "add" &&
          sent?.state === "succeeded" &&
          sent.items.some(
            (i) =>
              i.id === mutation.id && "revision" in mutation && i.revision === mutation.revision,
          ) &&
          !this.snapshot?.comments.some((c) => c.id === mutation.id)
        ) {
          if (mutation.kind === "remove") return;
          if (comment)
            mutation = { kind: "add", id: comment.id, body: comment.body, anchor: comment.anchor };
        }
        this.accept(await this.api.changes_update_review({ ...target, mutation }));
      } catch {
        const latest = await this.read().catch(() => null);
        const current = latest?.comments.find((c) => c.id === mutation.id);
        if (!latest || (mutation.kind === "remove" ? current : current?.body !== mutation.body))
          this.recover(comment);
      }
    }).catch(() => {});
  }
  send(intent: Intent, checkDestination: () => void) {
    return this.run(async () => {
      checkDestination();
      const target = await this.target();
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

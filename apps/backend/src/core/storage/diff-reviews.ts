import type { ReviewSnapshot } from "@orkestrator/protocol/contract/domains/git";
import type { StorageContext } from "./context.js";
import type { StorageFiles } from "./files.js";
import type { StorageRepositories } from "./repositories.js";

export type ReviewRow = ReviewSnapshot & {
  fingerprint?: string;
  generation?: string;
  ownerPid?: number;
  ownerStart?: string | null;
};
export type ReviewChange = (row: ReviewRow | undefined) => ReviewRow;

/** Review writers share the queue lease. The acknowledgement and the message
 * are buffered in one SQLite commit, so even a drained queue has a receipt. */
export class DiffReviews {
  constructor(
    private context: StorageContext,
    private files: StorageFiles,
    private repos: StorageRepositories,
  ) {}
  read(id: string) {
    return this.context.loadStoreRow(this.files.diffReviewsFile(), id, { unreadable: "throw" }) as
      ReviewRow | undefined;
  }
  private write(id: string, change: ReviewChange) {
    return this.context.updateStoreRow(this.files.diffReviewsFile(), id, (old) => {
      const value = change(old as ReviewRow | undefined);
      return value === old ? { result: value } : { value, result: value };
    });
  }
  update(id: string, change: ReviewChange) {
    return this.repos.promptQueues.enqueuePromptQueueMutation(async () => {
      await this.repos.nativeAgentSessions.assertEnvironmentAcceptsBackgroundState(
        id,
        "Diff review",
      );
      return this.write(id, change);
    });
  }
  async publish(id: string, key: string, message: unknown, change: ReviewChange) {
    let receipt: ReviewRow | undefined;
    await this.repos.prompts.enqueuePromptQueueMessage(key, id, message, () => {
      receipt = this.write(id, change);
    });
    return receipt!;
  }
  async delete(id: string) {
    await this.repos.promptQueues.enqueuePromptQueueMutation(async () => {
      this.context.updateStoreRow(this.files.diffReviewsFile(), id, () => ({
        delete: true,
        result: undefined,
      }));
    });
  }
}

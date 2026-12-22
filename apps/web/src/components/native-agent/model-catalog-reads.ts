import type { AgentModel } from "@orkestrator/protocol/native-agent";

/** One catalogue read, as it stood when it started. */
export type ModelCatalogRead = { order: number; refreshes: number };

/**
 * Orders the catalogue reads of one tab. They can overlap (two first-use reads
 * for different platforms, one read per refresh event) and settle in any order,
 * so each platform keeps the answer of the read that started last.
 */
export class ModelCatalogReads {
  private started = 0;
  private refreshes = 0;
  private readonly answeredBy = new Map<string, number>();
  private readonly followUps = new Set<string>();

  begin(): ModelCatalogRead {
    this.started += 1;
    return { order: this.started, refreshes: this.refreshes };
  }

  /** The node's saved lists changed, so a read already running may hold the old ones. */
  noteRefresh(): void {
    this.refreshes += 1;
  }

  /** Whether no refresh was announced since `read` started. */
  isFresh(read: ModelCatalogRead): boolean {
    return read.refreshes === this.refreshes;
  }

  /** Read again once the first-use request `requestKey` settles. */
  requestFollowUp(requestKey: string): void {
    this.followUps.add(requestKey);
  }

  /** Whether `requestKey` was asked to read again; answers once per request. */
  takeFollowUp(requestKey: string): boolean {
    return this.followUps.delete(requestKey);
  }

  /** The rows of `catalog` to show: those of platforms no later read has answered. */
  accept(read: ModelCatalogRead, catalog: AgentModel[]): AgentModel[] {
    const accepted = catalog.filter(
      ({ platform }) => (this.answeredBy.get(platform) ?? 0) <= read.order,
    );
    for (const { platform } of accepted) this.answeredBy.set(platform, read.order);
    return accepted;
  }

  /** Forget another environment's answers. Reads still running keep their order. */
  reset(): void {
    this.answeredBy.clear();
    this.followUps.clear();
  }
}

/** `current` with the accepted rows in place; platforms they lack keep theirs. */
export function withAcceptedModels(accepted: AgentModel[], current: AgentModel[]): AgentModel[] {
  const replaced = new Set(accepted.map((model) => model.platform));
  return [...accepted, ...current.filter((model) => !replaced.has(model.platform))];
}

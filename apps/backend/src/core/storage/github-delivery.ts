import type { StorageContext } from "./context.js";

export interface GitHubIntent {
  operationId: string;
  sequence: number;
}

export interface GitHubTarget {
  environmentId: string;
  containerId: string;
  state: "pending" | "applying" | "updated" | "stopped" | "failed";
  attempts: number;
  retryAt: number;
  /** Orders distinct writes of one revision inside the container. */
  generation?: number;
  /** What the write with `generation` did, so only its recovery reuses it. */
  effect?: "token" | "clear";
}

export interface GitHubDelivery extends GitHubIntent {
  revision: number;
  targets: GitHubTarget[];
}

/** One retained desired state per installation. A replacement supersedes all
 * unfinished deliveries. Readers never wait behind a Docker call; writers
 * hold the lease for one container at a time. */
export class GitHubDeliveryRepository {
  constructor(private readonly context: StorageContext) {}

  private deliveryFile() {
    return this.context.file("github-delivery.json");
  }

  read() {
    return this.context.loadJson<GitHubDelivery | null>(this.deliveryFile(), () => null);
  }

  /**
   * A hold covers at most one container: a host token lookup, a Docker
   * status read and one docker exec (30 s, which includes the container's
   * own 20 s fence lock). Both limits exceed that, as `acquireLease` requires.
   */
  static readonly LEASE = { staleMs: 120_000, acquireTimeoutMs: 180_000 };

  serialize<T>(work: (save: (row: GitHubDelivery) => Promise<void>) => Promise<T>) {
    return this.context.serialize(
      this.deliveryFile(),
      "GitHub credential delivery",
      () =>
        work(async (row) => {
          row.revision++;
          this.context.updateStore(
            this.deliveryFile(),
            () => row,
            (stored) => {
              Object.assign(stored, row);
            },
          );
        }),
      GitHubDeliveryRepository.LEASE,
    );
  }
}

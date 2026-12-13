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
}

export interface GitHubDelivery extends GitHubIntent {
  revision: number;
  targets: GitHubTarget[];
}

/** One retained desired state per installation. A replacement supersedes all
 * unfinished deliveries. Readers never wait behind a Docker call. */
export class GitHubDeliveryRepository {
  constructor(private readonly context: StorageContext) {}

  private deliveryFile() {
    return this.context.file("github-delivery.json");
  }

  read() {
    return this.context.loadJson<GitHubDelivery | null>(this.deliveryFile(), () => null);
  }

  serialize<T>(work: (save: (row: GitHubDelivery) => Promise<void>) => Promise<T>) {
    return this.context.serialize(this.deliveryFile(), "GitHub credential delivery", () =>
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
    );
  }
}

/**
 * The report a merge leaves on its environment: what was untested, unreliable
 * or failing without holding it. It is written right before the merge is sent
 * and taken back when nothing merged, so it never describes another attempt.
 */
import type { Environment } from "../models.js";
import type { StorageService } from "../storage/index.js";

export class MergeReports {
  constructor(private readonly storage: Pick<StorageService, "updateEnvironment">) {}

  async write(environmentId: string, prUrl: string, report: string[]): Promise<void> {
    await this.storage.updateEnvironment(
      environmentId,
      { prMergeReport: report },
      (current) => current.prUrl?.toLowerCase() === prUrl.toLowerCase(),
    );
  }

  /** Removes the report of a pull request that did not merge. */
  async drop(environmentId: string, prUrl: string): Promise<void> {
    await this.storage.updateEnvironment(
      environmentId,
      { prMergeReport: null },
      (current) =>
        current.prUrl?.toLowerCase() === prUrl.toLowerCase() &&
        current.prState !== "merged" &&
        hasReport(current),
    );
  }
}

export const hasReport = (environment: Pick<Environment, "prMergeReport">): boolean =>
  environment.prMergeReport !== undefined && environment.prMergeReport !== null;

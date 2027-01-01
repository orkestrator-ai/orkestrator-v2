/**
 * When GitHub's checks may stand in for the affected tests. They never hold a
 * merge while "Require checks to pass" is off. But once every one of them
 * passed for the exact commit, running the tests again here only costs time.
 *
 * This asks GitHub sparingly: a merge check makes a pass every few seconds.
 */
import type { Environment } from "../models.js";

/**
 * What GitHub's checks say about one commit.
 *
 * - `passed`: each one has finished and passed, and a CI job is among them.
 * - `unsettled`: the same, but so recently that a job which depends on them may
 *   not be listed yet.
 * - `other`: anything else, also when they could not be read. It spares nothing.
 */
export type GitHubChecksReading =
  { state: "passed" } | { state: "unsettled"; waitMs: number } | { state: "other" };

/** How soon a running merge check asks again, without and with a sign that they passed. */
export const CHECKS_ASK_MS = 60_000;
export const CHECKS_ASK_PASSED_MS = 15_000;

export const SPARED_REPORT =
  "GitHub's checks passed for this commit, so the affected tests did not run again here.";

export interface GitHubChecksSource {
  /** Asks GitHub now. May reject: unread checks count as `other`. */
  readChecks(environment: Environment, headSha: string): Promise<GitHubChecksReading>;
  /** Whether the monitor's last reading had every check of this commit passed. */
  monitoredChecksPassed(environmentId: string, headSha: string): boolean;
  now(): number;
}

interface Asked {
  headSha: string;
  at: number;
  /** Which question it answers; a later one has a higher number. */
  order: number;
  reading: GitHubChecksReading;
}

export class GitHubChecks {
  private readonly asked = new Map<string, Asked>();
  private order = 0;

  constructor(private readonly source: GitHubChecksSource) {}

  /**
   * GitHub's answer now, which every merge attempt asks for. Never rejects. Two
   * can be under way at once: an answer that comes in after the one to a later
   * question is out of date, so the later one counts.
   */
  async read(environment: Environment, headSha: string): Promise<GitHubChecksReading> {
    const at = this.source.now();
    const order = ++this.order;
    const reading = await this.source
      .readChecks(environment, headSha)
      .catch((): GitHubChecksReading => ({ state: "other" }));
    const last = this.asked.get(environment.id);
    if (last && last.order > order) return last.headSha === headSha ? last.reading : reading;
    if (this.asked.size > 5_000) this.asked.delete(this.asked.keys().next().value!);
    this.asked.set(environment.id, { headSha, at, order, reading });
    return reading;
  }

  /**
   * The last answer while it is fresh enough for a check that goes on anyway.
   * Never for a merge attempt: a check can have started again since.
   */
  async follow(environment: Environment, headSha: string): Promise<GitHubChecksReading> {
    const last = this.asked.get(environment.id);
    if (!last || last.headSha !== headSha) return this.read(environment, headSha);
    const since = this.source.now() - last.at;
    if (last.reading.state === "unsettled") {
      const waitMs = last.reading.waitMs - since;
      return waitMs > 0 ? { state: "unsettled", waitMs } : this.read(environment, headSha);
    }
    // A good answer ends a run, so it stands only for a moment.
    const soon =
      last.reading.state === "passed" || this.source.monitoredChecksPassed(environment.id, headSha);
    return since >= (soon ? CHECKS_ASK_PASSED_MS : CHECKS_ASK_MS)
      ? this.read(environment, headSha)
      : last.reading;
  }
}

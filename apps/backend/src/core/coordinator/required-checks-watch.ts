/**
 * Asks GitHub which required checks block a followed pull request, for a
 * machine whose "Require checks to pass" setting is off. Bounded and slow on
 * purpose: a check that is only starting is not news, and one answer is enough.
 */
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

const log = createLogger("coordinator");

/** How long a pull request stays blocked before GitHub is asked why. */
export const REQUIRED_CHECKS_GRACE_MS = 2 * 60_000;
const ASK_AGAIN_MS = 5 * 60_000;
const MAX_WATCHED = 1_000;

export class RequiredChecksWatch {
  private readonly watched = new Map<string, { since: number; askedAt?: number }>();

  constructor(
    private readonly now: () => number,
    /** One sentence naming the checks that failed or never ran, or null. */
    private readonly read: ((prUrl: string) => Promise<string | null>) | undefined,
  ) {}

  forget(key: string): void {
    this.watched.delete(key);
  }

  /**
   * The sentence for a pull request GitHub blocks, once it is known.
   * `fallback` stands in when GitHub was asked and named no check.
   */
  async blocked(
    key: string,
    prUrl: string,
    fallback: string | null = null,
  ): Promise<string | null> {
    if (!this.read) return null;
    const now = this.now();
    const entry = this.watched.get(key) ?? { since: now };
    this.watched.set(key, entry);
    if (this.watched.size > MAX_WATCHED) this.watched.delete(this.watched.keys().next().value!);
    if (now - entry.since < REQUIRED_CHECKS_GRACE_MS) return null;
    if (entry.askedAt !== undefined && now - entry.askedAt < ASK_AGAIN_MS) return null;
    entry.askedAt = now;
    try {
      return (await this.read(prUrl)) ?? fallback;
    } catch (error) {
      log.warn("pr.required-checks-failed", { error: formatLogError(error) });
      return fallback;
    }
  }
}

/**
 * The one notification that an update or restart cut agents off, kept until a
 * window can show it (`docs/architecture/unread-attention.md`, "One quiet
 * notification").
 *
 * The start that finds the cut turns raises it before the gateway listens, so
 * no client is there for the event, and the desktop app's stream opens before
 * its window listens. The event still goes out like any other; this copy waits
 * for the first window that asks with `take_interruption_notice`. In memory
 * only: a backend that stops first leaves the environments' marks, which say
 * the same.
 */
import { isInterruption } from "@orkestrator/protocol/failure-reasons";
import type { EnvironmentAttentionEvent } from "@orkestrator/protocol/environment-attention";
import type { Environment } from "./models.js";

export class InterruptionNotice {
  private held: EnvironmentAttentionEvent | undefined;
  private asked = false;

  constructor(private readonly environment: (id: string) => Promise<Environment | null>) {}

  /** Keeps an interruption. Once a window has asked, windows hear them live. */
  hold(event: EnvironmentAttentionEvent): void {
    if (!this.asked && isInterruption(event.failureReason)) this.held = event;
  }

  /**
   * The kept event, for one caller only. Nothing once its environment holds no
   * interrupted work any more: it was looked at, or carried on, in the meantime.
   */
  async take(): Promise<EnvironmentAttentionEvent | null> {
    this.asked = true;
    const event = this.held;
    this.held = undefined;
    if (!event) return null;
    const environment = await this.environment(event.environmentId);
    return environment?.unreadSessionEntries?.some(({ failureReason }) =>
      isInterruption(failureReason),
    )
      ? event
      : null;
  }
}

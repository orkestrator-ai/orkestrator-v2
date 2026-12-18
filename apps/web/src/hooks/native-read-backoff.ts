/**
 * Coalesce poll ticks and push invalidations until the next retry. The retry
 * invalidates the shared coordinator, so hidden views stay paused. Explicit
 * reads (including post-mutation reconciliation) always bypass this gate.
 */
export class NativeReadBackoff {
  private timer?: ReturnType<typeof setTimeout>;
  private delay = 500;

  get waiting() {
    return this.timer !== undefined;
  }

  retry(invalidate: () => void) {
    if (this.waiting) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      invalidate();
    }, this.delay);
    this.delay = Math.min(8000, this.delay * 2);
  }

  reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.delay = 500;
  }
}

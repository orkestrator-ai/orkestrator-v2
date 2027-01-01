/**
 * Cleanup of test fixtures that start side by side. Each fixture registers its
 * stop as soon as it exists, before the setup that may still fail, so a failed
 * start leaves no other fixture running.
 */
export class FixtureCleanup {
  private steps: Array<() => unknown> = [];

  /** Registers one stop; the last registered runs first. */
  add(step: () => unknown): void {
    this.steps.push(step);
  }

  /**
   * Waits until every start has settled, so none registers a stop after the
   * cleanup. If one failed, stops what did start and throws that failure.
   */
  async startAll<T extends readonly unknown[] | []>(
    starts: T,
  ): Promise<{ -readonly [K in keyof T]: Awaited<T[K]> }> {
    const settled = await Promise.allSettled<unknown>(starts);
    const failed = settled.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failed) {
      await this.stopAll().catch((error: unknown) => {
        throw new AggregateError([failed.reason, error], "a fixture failed to start and to stop");
      });
      throw failed.reason;
    }
    return settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as never;
  }

  /** Runs every stop, whichever of them fails, then throws the failures. */
  async stopAll(): Promise<void> {
    const failures: unknown[] = [];
    for (const step of this.steps.splice(0).reverse()) {
      try {
        await step();
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) throw new AggregateError(failures, "fixtures did not stop cleanly");
  }
}

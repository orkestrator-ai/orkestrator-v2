/** Visits `values` with at most `concurrency` visits in flight at once. */
export async function mapWithConcurrency<T>(
  values: readonly T[],
  concurrency: number,
  visit: (value: T) => Promise<void>,
): Promise<void> {
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, values.length) }, async () => {
      while (nextIndex < values.length) {
        const value = values[nextIndex]!;
        nextIndex += 1;
        await visit(value);
      }
    }),
  );
}

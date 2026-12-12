# Usage history at 20,000 sessions

**Adopt incremental aggregation for its lower memory use.** At the retention
threshold it saved 19.72 MiB (45%) of peak live heap for the full report and
21.75 MiB (49%) for a narrow filter. The tradeoff was an extra 10.3 ms (6%)
on the median full report and 1.4 ms on the filtered report. A repeat query
still uses the finished report cache. If shorter pauses are the goal, this
change alone does not achieve it.

## Results

One run on Linux x64, Intel Core Ultra 9 285H, Bun 1.4.4. Times in milliseconds.
Peak is the median sampled peak **live JavaScript heap above pre-query heap**.
Pause measures how long a queued immediate waited for the event loop.

| Query | Reader | Median cold query | Median pause | Longest pause | Peak MiB |
| --- | --- | ---: | ---: | ---: | ---: |
| 90 days, all | Materialized | 162.23 | 162.24 | 178.18 | 43.98 |
| 90 days, all | Incremental | 172.53 | 172.54 | 204.35 | 24.26 |
| 7 days, Codex, env-0 | Materialized | 112.20 | 112.21 | 113.48 | 43.98 |
| 7 days, Codex, env-0 | Incremental | 113.62 | 113.63 | 114.71 | 22.23 |

The serialized values alone occupied 19.49 MiB in UTF-8. Both readers
retained **22.18 MiB** just after fetching the list, including keys and
row objects. At the last parse the old reader held another 21.80 MiB of
parsed records and array entries before aggregation began. The incremental
reader had already accumulated nearly the entire report at that point.
Its additional live heap was 2.08 MiB for all sessions and about 0.05 MiB
with filters, including session keys used to count distinct sessions by model.
The list remains live through the scan. Memory still grows with recording size.

## Reproduction

From the checkout with dependencies installed, run the opt-in benchmark and
the focused regression checks separately.

```sh
mise run test:logged -- --name usage-bench --show-output -- bun scripts/benchmark-usage-history.ts
mise run test:logged -- --name usage-store --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/usage-history-store.test.ts ./src/core/usage-history-record.test.ts --parallel=2 --only-failures
```

The [benchmark](../../scripts/benchmark-usage-history.ts) seeds a temporary
SQLite database with 20,000 sessions across 100 environments, four turns per
session and two models. The clock stays at local noon on 12 December 2026.
It substitutes the materializing reader from `81d6da004` on one store
instance. Both readers use the same parser, aggregation and cache insertion.

- Warm each reader once per query, then alternate order over 11 pairs. Clear
  the report cache and collect garbage before each timed call. Cold means a
  report cache miss with warm application and filesystem caches.
- Compare the complete reports after every pair, including daily and platform
  series, costs, tokens, session counts and labels. All 24 pairs matched.
  The reports covered 20,000 and 57 sessions respectively. Both included
  the start date of 23 September and the Pi option from the oldest row.
  The filtered report used both names from Claude row 19801 despite excluding
  Claude from its totals.
- Measure memory separately over three passes. Collect before reading
  `heapUsed` at baseline, after listing, every 5,000 records during parsing
  and aggregation, and after return. Without a collection Bun reported stale
  readings, including zero growth. These samples exclude short-lived garbage,
  native SQLite allocations and peaks between samples. They cannot establish
  process high-water memory or individual garbage collection pause times.
- The 45 focused tests passed. A second connection purged and wrote after
  the list was read. The in-flight report matched the old snapshot and the
  next query saw both commits. Tests also cover replacing a database at the
  same revision, repeat reads, mutation of returned reports, changes to
  labels and turns, deletion, eviction and local day rollover.
- The benchmark is opt-in, so the default suite carries a smaller copy of its
  parity check: `usage-history-store.test.ts` seeds 2,000 sessions of the
  same shape plus an unreadable and an invalid row, and requires the
  incremental and materializing readers to return equal reports for full,
  platform-filtered and environment-filtered queries, including the
  whole-recording start date, platform options and the newest label taken
  from an excluded session.

The pause includes scheduling overhead and any collections during the query.
The synchronous generator yields to the aggregation loop only. It does not
let other event-loop work run during the scan. A shared host and 11 samples
make maxima noisy. Synthetic rows with short names and two day buckets in
most sessions do not cover the range of real record sizes or write contention.

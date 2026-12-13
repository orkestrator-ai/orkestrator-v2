# Bounded reads for CLI receipts

**Recommendation — adopt four readers for listing in a follow-up.** At 1,000
files, four readers cut the median scan by 64% across two runs. At 50 files
they saved 1.09–1.38 ms. The median process peak rose by 0.13–0.45 MiB.
All 640 timed listings matched the serial result in full, including order.

Eight readers were fastest. Doubling the peak concurrent reads from four to
eight saved another 2.46–2.47 ms at 1,000 files but only 0.04–0.16 ms at 50,
and raised median peak memory by another 0.45–0.53 MiB at 1,000. Four is a
conservative choice for a local command on a shared machine. Two kept memory
close to serial but took 7.41–7.45 ms longer than four at 1,000.

This [efficiency review experiment](2026-12-12-repository-efficiency.md#additional-opportunities-to-measure)
keeps the pool in the benchmark. The shipped command still scans serially.
Admission, saving and pruning are outside the experiment.

## Measurements

Bun 1.4.4 on macOS arm64 (Darwin 27.2.0), 12 December 2026. Each pair is
**first run / repeat** on the same host, 40 fresh processes per row per run.
Time covers one listing, including directory enumeration, metadata checks,
reading, validation, sorting and slicing. Peak reads is the largest number
of pending file content reads seen in a sample. It reached the same value in
both runs. Memory is the high-water resident size of the whole child process.

| Files | Readers | p50 ms | p95 ms | Peak reads | p50 peak MiB | Max peak MiB |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 50 | Serial | 3.31 / 2.67 | 4.39 / 3.06 | 1 | 10.28 / 10.39 | 10.48 / 10.53 |
| 50 | 2 | 2.41 / 1.94 | 3.15 / 2.17 | 2 | 10.22 / 10.28 | 10.42 / 10.47 |
| 50 | 4 | 1.93 / 1.58 | 2.46 / 1.82 | 4 | 10.45 / 10.52 | 10.67 / 10.73 |
| 50 | 8 | 1.77 / 1.54 | 2.09 / 1.67 | 8 | 10.86 / 10.81 | 11.44 / 11.22 |
| 1,000 | Serial | 39.30 / 39.32 | 42.89 / 46.52 | 1 | 12.59 / 12.52 | 13.08 / 12.95 |
| 1,000 | 2 | 21.58 / 21.58 | 25.60 / 24.66 | 2 | 12.67 / 12.69 | 12.78 / 12.88 |
| 1,000 | 4 | 14.17 / 14.13 | 17.31 / 18.95 | 4 | 13.02 / 12.97 | 13.28 / 13.28 |
| 1,000 | 8 | 11.70 / 11.67 | 13.32 / 12.62 | 8 | 13.55 / 13.42 | 14.34 / 14.31 |

## Reproduce

From the repository root with dependencies installed, run the first command
twice for the two independent samples. The [benchmark](../../packages/cli/scripts/benchmark-receipts.ts)
prints one table per invocation and cleans up its temporary directories.
The [parity tests](../../packages/cli/tests/client-receipt-list.test.ts) run separately.
The [benchmark tests](../../packages/cli/tests/client-receipt-benchmark.test.ts)
exercise sampling, percentiles, the memory unit, the `--sample` entry point and
the comparison's checks in process, without timing anything.

```sh
mise run test:logged -- --name receipt-benchmark --show-output -- bun packages/cli/scripts/benchmark-receipts.ts
mise run test:logged -- --name cli-list --show-output -- bun test --cwd packages/cli --preload ../../tests/setup-node.ts ./tests/client-receipt-list.test.ts --parallel=1
```

- The [serial store](../../packages/cli/src/client/receipts.ts) and
  [command](../../packages/cli/src/client/commands/run.ts) at `1df104514`
  match baseline `81d6da004`. The parent splits 50 or 1,000 synthetic receipts
  evenly between two installations. Newer receipts have older file modification
  times. Groups of four share an update time across installations, including
  the group split by the default limit of 50 at 1,000 files.
- A serial scan warms the fixture and supplies the reference. Each round rotates
  the execution order. Each child counts pending and total `fs.readFile` calls.
  The parent checks that the read count matches the file count, concurrency
  stays within the bound and the 50 returned items match the reference by
  SHA-256 digest of the ordered JSON. Percentiles use nearest rank. Peak RSS comes from
  `process.resourceUsage().maxRSS` immediately after the scan, before hashing.
  That value is in KiB (Node's `getrusage` contract, which Bun follows; Bun
  1.4.4 on this host reported 4,560 for a 4.67 MB resident set), so the script
  divides it by 1,024 for MiB. A child's `Subprocess.resourceUsage().maxRSS`
  is in bytes instead.
- Each pool processes one directory at a time. Workers take the next index and
  call the store's existing reader, including its size and type checks. Results
  occupy their enumeration slots so a stable sort by validated `updatedAt`
  preserves serial ties. The limit applies once across all valid receipts.
- Tests compare complete objects against the command's JSON for the default
  and limits 1, 51 and 1,000. With one more tied file than the widest pool,
  they force the first file, and from four readers also the first reused
  worker's file, to finish last. They assert that no width ever has more files
  between metadata check and content read than its bound, and that pools reach
  exactly that bound. They inject permission and disappearance errors in and
  after the metadata check, and
  cover a missing root, malformed JSON, an invalid namespace, the 8 KiB
  boundary, a directory, a symlink and a non-JSON file. Spies observed no file
  mutations, receipt saves or updates, or network requests during listing.

## Limits of the evidence

Treat these as comparisons within a run. During development, an earlier
40-round run on this host saw a 79.96 ms serial p50 and 313.91 ms p95
at 1,000 files. The table uses both runs after the final allocation edit.
The serial code did not change, so absolute latency can vary considerably.
These are warm local files on one shared host. Cold storage, network mounts,
Linux, actual receipt distributions and concurrent writers were unmeasured.
Startup and command formatting are outside the timer. The read counter adds
overhead to every variant and measures outstanding promises, not disk queue
depth. RSS includes startup and runtime allocations. Small differences may
reflect noise. The pool bounds active work but still holds one directory's
slots and all valid receipts for sorting.

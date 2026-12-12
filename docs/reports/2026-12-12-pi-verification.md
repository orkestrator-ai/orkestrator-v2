# Pi bundle verification on startup

**Adopt the shared initial read.** Across the two walks of the installed Pi bundle, it saved 416 metadata reads per startup. The median fell by 5.70 ms warm and 14.98 ms cold on this host. Both paths did the same digest work.

## Results

Pi 1.9.1 for Linux x64, 208 auxiliary files (7,638,079 bytes) and a separate 123,615,408-byte launcher. Bun 1.4.4, Linux 7.1.8-arch1-3, Btrfs. The [baseline](https://github.com/orkestrator-ai/orkestrator-v2/tree/81d6da004/packages/toolchain) matches the toolchain sources at the start of this change (`1df104514`).

| Stamp state | Implementation | Auxiliary lstat calls | Auxiliary files hashed | Launcher hashes | Median ms | p95 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Warm | Baseline | 832 | 0 | 0 | 19.87 | 25.84 |
| Warm | Shared | 416 | 0 | 0 | 14.17 | 19.79 |
| Cold | Baseline | 1,040 | 208 | 1 | 97.64 | 125.26 |
| Cold | Shared | 624 | 208 | 1 | 82.66 | 101.41 |

Cold starts with the installed tree and no stamp file. Warm immediately reuses the resulting stamps. The harness ages the files beyond the normal two-second race window before sampling. Each invocation includes initial validation and final verification, each of which rebuilds the aggregate SHA-256 over the sorted paths, sizes, executable flags and file digests. A cold run adds one post-hash observation per file. A warm run reads zero file payload bytes for hashing.

The [benchmark](../../scripts/benchmark-pi-verification.ts) times the Pi-only manager call including locking, activation and stamp persistence. It discards one pair of cold/warm runs per implementation, then alternates implementation order for 20 rounds on the same tree. It counts explicit auxiliary `lstat` calls and file hash streams through wrappers in a dedicated process and asserts the counts for every path on every run. Byte totals come from the verified manifest. Directory enumeration, stamp-file reads and launcher stats are outside the auxiliary counts.

This measures stamp cache temperature with the OS page cache left alone. Download, extraction, executable probes, version leases, process startup and other tools are excluded. Wrappers add overhead, and filesystem latency, host load and hashing throughput vary. The counts are more portable than the timings. Twenty samples give a limited view of the tail. No macOS timing or live code signing was measured.

## Correctness

The [store](../../packages/toolchain/src/file-stamps.ts) validates a regular file with a fresh bigint lstat on every visit. That result supplies size, executable bits and stamp matching. Sharing across walks would miss intervening changes. Retaining both initial reads costs an extra filesystem round trip and can mix observations of different files. Neither approach locks a path against mutation after inspection.

A cache miss still compares device, inode, size and nanosecond timestamps after hashing, now also comparing mode. An unstable installed bundle entry loses its stamp and fails verification with a typed `UnstableBundleEntryError`. Both launcher branches, including the macOS repairable one Pi uses, treat that as an invalid installation and reinstall rather than failing the launch. Staging still hashes directly. The [manager](../../packages/toolchain/src/manager.ts) keeps the launcher and repairable upstream copy outside the tree digest. Stamp age, periodic and forced full checks, signature policy and the persisted format stay in place.

Focused store and manager tests cover replacement during hashing, racy stamps, warm-cache mode changes, size changes, same-size tampering, links, full checks and repairable launcher handling. [Launch-level race tests](../../packages/toolchain/src/manager-bundle-races.test.ts) change a bundle file mid-hash (same-size rewrite, mode change, sibling swapped for a symlink after listing) on both launcher branches and expect one reinstall, and replace an auxiliary file with same-size bytes between a warm launch's two walks and expect final verification to refuse activation. Two native macOS signature tests skip on Linux. [A unit test](../../tests/unit/benchmark-pi-verification.test.ts) runs the benchmark's measurement on a two-file synthetic bundle, so its wrappers and count assertions are exercised by the default suite.

## Reproduce

From the repository root with dependencies installed and the baseline commit available, use a fresh directory under ignored output. The harness checks the archive against the pinned digest and never launches Pi.

```bash
mkdir -p output
work=$(mktemp -d output/pi-bench.XXXXXXXX)
git archive 81d6da004 packages/toolchain/src | tar -x -C "$work"
ln -s "$PWD/packages/toolchain/node_modules" "$work/packages/toolchain/node_modules"
curl --fail --location -o "$work/pi.tar.gz" \
  https://github.com/earendil-works/pi/releases/download/v1.9.1/pi-linux-x64.tar.gz
mise run test:logged -- --name pi-benchmark --show-output -- "$(mise which bun)" \
  scripts/benchmark-pi-verification.ts "$work/pi.tar.gz" "$work/packages/toolchain/src"
```

The temporary installation is removed automatically. The downloaded archive and baseline sources remain in `$work` for repeat runs.

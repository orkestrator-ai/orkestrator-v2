# WebKit generation reader intermittently receives EINVAL

- **ID:** 6193
- **Status:** open
- **Observed:** 2026-11-05 on macOS
- **Test:** `review regressions > exported paths reuse and force refresh; concurrent publishers preserve readers; idle pruning removes retired revisions`
- **File:** `tests/unit/playwright-webkit-host-libs.test.ts:651`

During `mise run test:logged -- --name merge-default-tests -- mise run test`,
the root group (one worker, alongside five workspace and two bridge slots)
failed opening `private/webkit-1/INSTALLATION_COMPLETE` with `EINVAL` in its
concurrent reader. The test took 41.10 ms and also produced an unhandled error.
Root totals: 3,635 passed, four failed, one error, 185 files, 178.24 seconds.
Two failures were flake-register integration issues subsequently corrected;
the remaining sidebar failure reproduced alone.

The complete owner passed alone (exit 0, 0.4 seconds) with:

```sh
mise run test:logged -- --name merge-webkit-alone -- bun test ./tests/unit/playwright-webkit-host-libs.test.ts --parallel=1 --only-failures
```

It also passed in a three-owner serial rerun. The owner matches `origin/main`
at `df4445371740bf3099c5c50876b2dff397b69758`. A race around publishing or
retiring a generation is a hypothesis; the precise filesystem operation that
caused EINVAL is unproved. No implementation, assertion, timeout or skip changed.

Original group evidence is under
`/private/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.o1RGn7/`
(`root-and-agent-support-tests.log`, compressed on aggregate completion).
The outer logged command uses `orkestrator-test-run.Bg16TH/merge-default-tests.log.gz`
under the same temporary root. Passing rerun output was deleted by the runner.

## Reobserved during the projection-hashing merge, 2026-11-05

`mise run test:logged -- --name merge-default -- mise run test` reproduced
the same `EINVAL` at line 651 in 56.54 ms. The root group used one worker
alongside five workspace and two bridge slots: 3,642 passed, two failed,
22,252 assertions across 185 files in 187.42 seconds. The other failure was
`HierarchicalSidebar > bulk-deletes a selected environment that still carries
a stale merge-cleanup error`, which reproduced alone (101 passed, one failed)
because `Delete selected` was absent; it is not classified as a flake. Its
owner and the sidebar implementation match `origin/main` at
`1a66d95c3912708a4b89dc88fa5c80c2e9653381`.

The complete WebKit owner passed alone (exit 0, 0.5 seconds) with:

```sh
mise run test:logged -- --name merge-webkit-rerun -- bun test ./tests/unit/playwright-webkit-host-libs.test.ts --parallel=1 --only-failures
```

Aggregate evidence: `orkestrator-test-run.dmrQu6/root-and-agent-support-tests.log.gz`
under the macOS temporary root recorded above. The isolated sidebar evidence
is `orkestrator-test-run.QkzK4Z/merge-sidebar-rerun.log.gz`. No test assertion,
implementation, timeout or skip was changed.

## Launch override review recurrence — 2026-11-05

Preparation at `2c3a5e7e7a1d8d37d6c95486ac5ee3f2b0cdda73` repeated the same
`EINVAL` at line 651 (44.33 ms), also reported as an unhandled error between
tests. The root group used one worker; the retained aggregate output has no
complete closing root summary, so per-group totals cannot be established.
The original command was
`mise run test:logged -- --name review-default-tests -- mise run test`.
Evidence is preserved in
`.orkestrator/review-artifacts/review-validation-da7187d5-86f1-423c-aa0c-4b906bd32d12/validation-04.stderr.txt`
(lines 478–519). The preparation package marked this failure `undetermined`
(`known-flaky`, `global-change`), because this branch adds a protocol package
export. No WebKit publication, pruning, or owner test code changes in the
branch diff against `origin/main`.

The unchanged complete owner passed alone (exit 0, 2.2 s):

```sh
mise run test:logged -- --name recorded-webkit -- bun test ./tests/unit/playwright-webkit-host-libs.test.ts --parallel=1 --only-failures
```

Passing output was deleted by the logged runner; no per-test totals were
retained. This is another observation of the existing flake, not a root-cause
fix. No assertions, skips, timing budgets, or WebKit implementation changed.

## Environment-deletion main merge — 2026-11-06

`mise run test:logged -- --name merge-default -- mise run test` repeated
`review regressions > exported paths reuse and force refresh; concurrent publishers preserve readers; idle pruning removes retired revisions`
at line 651 with `EINVAL` opening `INSTALLATION_COMPLETE` (11.45 ms).
The root group used one isolated worker; the component browser suite and
isolated gateway smoke were also running. Original evidence is
`/var/folders/y3/xxg06qlx09d2x3mjf0cv3wjc0000gn/T/orkestrator-test-run.HtWRHT/root-and-agent-support-tests.log.gz`.

The complete unchanged owner passed alone in 1.5 s, exit 0:
`mise run test:logged -- --name merge-webkit-reader-alone -- bun test ./tests/unit/playwright-webkit-host-libs.test.ts --parallel=1 --only-failures`.
Passing output was deleted by the logged runner; no isolated totals are inferred.
No implementation, assertion, timeout or skip changed. The cause remains unproved.

## Coordinator transcript review recurrence — 2026-11-06

At commit `decf86b98`, `mise run test:logged -- --name review-default-tests -- mise run test`
ran the root group with one worker alongside five workspace and two bridge
slots; a five-worker component-browser suite was also active. The same concurrent reader failed with EINVAL at line 651 in 177.14 ms.
The root group finished with 3,638 passed, 10 failed and two errors across
185 files in 821.36 s. Its other failures are not attributed to this case.
Evidence: `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.JSZUOY/root-and-agent-support-tests.log.gz`.

The unchanged complete owner passed alone with exit 0 in 2.2 s:

```sh
mise run test:logged -- --name review-webkit-owner -- bun test tests/unit/playwright-webkit-host-libs.test.ts --parallel=1 --only-failures
```

Passing output was deleted by the logged runner, so individual passing case
counts were not retained. This branch changes neither this owner nor its
implementation. No assertion, timeout or skip changed. The isolated pass
establishes intermittence; it does not establish the underlying cause.

## Investigation — 2026-11-06

Status stays open. Every recorded recurrence is on macOS (`/var/folders`, `/private/var/folders` temporary roots). On Linux, `mise run test:logged -- --name webkit-stress -- bun test tests/unit/playwright-webkit-host-libs.test.ts -t "concurrent publishers" --rerun-each=50` passed (3.8 s, exit 0). Reading `scripts/playwright-webkit-host-libs.ts`: while the reader loops, the only operation on `private/webkit-1` is `rename(pointer, privateWebkit)`, an atomic replacement of one relative symlink with another. Nothing removes or rewrites a generation directory (prune does not run concurrently, and `linkSharedBrowsers` skips the WebKit name). The `EINVAL` therefore most likely comes from APFS path resolution racing a symlink replaced by `rename`, not from a gap in the publish order. This is unproven without a macOS host. The script exists for Linux distributions that Playwright does not support, so the guarantee matters only on Linux. A fix needs a macOS reproduction, or a decision that the concurrent-reader assertion is Linux-only.

## Investigation (2026-11-15, status stays open)

No change. Every recurrence is on macOS and the Linux stress passes; the EINVAL needs a macOS reproduction or a decision on the concurrent-reader assertion's platform scope (see the 2026-11-06 investigation).

## Investigation (2026-11-19, status stays open)

Not reproduced on macOS (Mac A, Apple M5 Pro, 18 cores, APFS temporary root) at
base `fe9d1f5d6`: 120 serial single-case runs, 100 single-case runs under
`scripts/test-under-contention.ts --burners 8`, and 80 whole-file runs under
the same contention all passed. A standalone script that swaps a relative
symlink with `rename` 10,701 times while reading a file through it
(38,783 reads) saw no error, so a plain symlink replacement alone does not
produce the `EINVAL`. `--rerun-each` is unsuitable for this case: from the
second run the private `TMPDIR` the preload set is gone, `tmpdir()` returns
`/var/folders/...` while `.source.json` records the physical
`/private/var/...`, and line 615 fails every rerun. Use repeated processes.

## Note (2026-12-08, flake sweep): still open

- **CI:** The failed-job logs of 509 failed CI runs from 2026-11-16 to 2026-12-07 (`gh run view --log-failed`) were searched for this case's test names and owning file; it did not fail. The CI jobs scanned run Linux, and every
  recorded failure was on macOS, so their absence says little.
- **Not reproduced:** this sweep ran on Linux host C (x64, 12 cores),
  where the `EINVAL` from opening a file through a replaced symlink has not been
  seen; the 2026-11-19 macOS attempts also passed.
- **Needed:** a macOS run of repeated processes (not `--rerun-each`; see
  above) under contention, or the next failure's full error with its path.

## Sweep note (2026-12-16)

Linux, base `fc552f5ce`, host reachability checks off. Five fresh runs passed under contention (60 passed per run).

No EINVAL on Linux. Repeated fresh processes avoid the temporary-directory alias issue. Reproduce on macOS with the failing operation and physical path captured during symlink replacement before changing publication or pruning.

```sh
mise run test:logged -- --name tools-load --show-output -- bun scripts/test-under-contention.ts --core 6 --burners 3 -- bash -ec 'for i in {1..5}; do bun test ./tests/unit/playwright-webkit-host-libs.test.ts ./tests/unit/disposable-docker-daemon.test.ts --parallel=2 --only-failures; done'
```

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

The owner passed 8 of 8 runs under contention on Linux. The job logs of 426
failed CI runs from 2026-12-08 to 2026-12-30 were searched, and this case does
not appear.

**Still open because** every recorded EINVAL came from macOS, and a Mac was
not available for this sweep. Linux runs say nothing about it.

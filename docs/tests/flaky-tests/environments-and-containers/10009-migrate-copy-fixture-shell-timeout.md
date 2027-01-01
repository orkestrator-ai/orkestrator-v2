# Copy completion test's Bash fixture times out in the slow suite

- **ID:** 10009
- **Status:** resolved
- **Date observed:** 2026-11-20, macOS arm64, Bun 1.4.4.
- **Reviewed commit:** `8d3a72226b0c87a5bc32bb73ad068e784b982344`, base
  `e102a0dd55fc6360de61959c4ff843c9032cadfe`.
- **Test:** `verified copy helper > a missing listing completion times out as extract-failed`
  in `tests/unit/migrate-copy.test.ts:131`.
- **Original command:** `mise run test:logged -- --name slow-tests -- mise run test:slow`.
  Root and agent-support tests used one isolated Bun worker alongside the
  workspace and bridge groups.
- **Failure:** `spawnSync bash ETIMEDOUT` at the fixture's 5 s limit, before
  the assertion could read the script's completion status (5804.78 ms test
  duration). Root and agent-support reported 540 passed, one skipped and one
  failed across 33 files (625.21 s).
- **Complete owner rerun:** the aggregate runner's
  `bun test ./tests/unit/migrate-copy.test.ts --parallel=1` passed all 13 tests
  (1.7 s logged). The shell may have started slowly or waited on a child.
  The timeout alone does not establish which.
- **Evidence:** `orkestrator-test-run.B7Fj7m` in the host temporary directory,
  logs `root-and-agent-support-tests.log.gz` and
  `rerun-tests-unit-migrate-copy-test-ts.log.gz`. The status mismatch reported
  in [1140](../aggregate-validation-runs/1140-direct-history-cursors-0232-validation.md)
  occurred after the fixture returned and is a different symptom.

## Flaky sweep — 2026-12-08 (stays open)

Base `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`; Linux host A, Linux x86_64, 16 cores, rootless Docker 29.9.2, git 2.56.0, Bun 1.4.5. Not reproduced:

- `mise run test:contention -- --burners 6 -- bun test tests/unit/migrate-copy.test.ts -t 'completion times out' --isolate --rerun-each=5`:
  10 pass.
- Spawn latency at the level [5561](5561-portable-input-stamps-spawn-latency-deadline.md)
  measured on the macOS host during its failures (279–379 ms). With a
  temporary `PATH` of wrappers that sleep 0.35 s before running `tar`, `tee`,
  `awk`, `seq`, `mkdir`, `sha256sum`, `cut`, `mktemp`, `grep` and `cat`,
  both timeout cases passed in 4.1 s together, under the fixture's 5 s
  `spawnSync` limit. The pipeline's consumers start in parallel, so spawn
  latency alone at that level does not explain 5.8 s.
- Ten fresh processes of the whole owner under `--burners 6`: 10 pass.

Nothing was changed. Raising the 5 s fixture limit without a reproduction
would only hide the stall. Needed: on a recurrence, time a few spawns of
`/usr/bin/true` as [5561](5561-portable-input-stamps-spawn-latency-deadline.md)
describes, and check for a `bash` child left `Z <defunct>`.

## Reproduction — 2026-12-11 (stays open)

Base `69d101351` (`main`), branch `fix-listing-timeout-f02f2348e475-r1`;
Linux host B, Linux x86_64, 16 cores, Bun 1.4.4, GNU bash 5.3.20, git 2.56.0.
Host load average was about 12 before the runs.

**CPU starvation reproduced the Bash timeout in the sibling root case.**
The contention runner pins the command and its burners to one core.

- `bun scripts/test-under-contention.ts --burners 150 -- bun test tests/unit/migrate-copy.test.ts -t 'completion times out' --rerun-each=3`:
  6 pass (246 s elapsed).
- At 250 burners, the timing-only copy with the original poll logger passed
  5 of 6 test executions. The `root` case failed once with
  `spawnSync bash ETIMEDOUT` (5940.02 ms). The six measured calls took
  4.7–5.9 s. The Linux trial did not confirm the Bash timeout in the
  `listing` case tracked here.
- At 250 burners, the array-based poll logger copy passed 3 of 6 test
  executions. Three reached Bun's five-second test deadline
  (`killed 1 dangling process`, with `status` `null`, 5066–5636 ms).
  The variant breakdown for those three failures was not preserved.

### Repeat the 250-burner experiment

The review evidence contains the experiment notes. This recipe reconstructs
the temporary copies from those notes and the committed fixture. Run it on
Linux with `taskset` and GNU tar, from the repository root. Create the two
copies next to the owner so their relative imports resolve.

```bash
baseline=$(mktemp tests/unit/migrate-copy-timed-XXXXXX.test.ts)
array_logger=$(mktemp tests/unit/migrate-copy-array-XXXXXX.test.ts)
git show ebdac9bf5:tests/unit/migrate-copy.test.ts > "$baseline"
```

In `$baseline`, edit only the parameterized timeout test. Prepare its
archive before the timer, then record the elapsed time to stderr before the
first assertion. Keep both deadlines and all assertions.

```diff
       symlinkSync("/dev/null", join(work, `${missing}.status`));
+      const input = archiveOf(root);
+      const startedAt = performance.now();
       const run = spawnSync(
@@
-          input: archiveOf(root),
+          input,
@@
       );
+      console.error(missing, performance.now() - startedAt, "ms");
       expect(run.error).toBeUndefined();
```

Copy the timed baseline with `cp "$baseline" "$array_logger"`. In
`$array_logger`, change the Bash wrapper's poll logger to buffer the
same values and flush them after saving the helper's status.

```diff
-            'sleep() { wait; printf "%s\\n" "$1" >> "$COPY_TEST_WAIT_LOG"; }',
+            "polls=()",
+            'sleep() { wait; polls+=("$1"); }',
             'source "$1" "${@:2}"',
             "status=$?",
+            'printf "%s\\n" "${polls[@]}" > "$COPY_TEST_WAIT_LOG"',
```

Run each command separately. The filter selects `listing` and `root`, and
three executions of each case give six results per copy. A test failure
produces a nonzero command exit. Remove the temporary copies after both runs.

```bash
mise run test:logged -- --name flake-10009-baseline -- \
  bun scripts/test-under-contention.ts --burners 250 -- \
  bun test "./$baseline" -t 'completion times out' --rerun-each=3

mise run test:logged -- --name flake-10009-array -- \
  bun scripts/test-under-contention.ts --burners 250 -- \
  bun test "./$array_logger" -t 'completion times out' --rerun-each=3

rm -- "$baseline" "$array_logger"
```

### Timing and interpretation

**Where the time goes.** A standalone harness ran the fixture's exact
`bash -c` wrapper through `spawnSync` (timeout raised to 60 s, measurement
only) and stamped `$EPOCHREALTIME` at shell start, at the helper's
`seq 1 600` and at the end:

| Burners | Runs | Total | Spawn to shell start | Shell start to poll loop | Poll loop (600 polls) | Exit to return |
| --- | --- | --- | --- | --- | --- | --- |
| 0 | 6 | 13–16 ms | 1–2 ms | 5–6 ms | 7 ms | 0 ms |
| 60 | 6 | 1.33–1.84 s | 125–264 ms | 639–767 ms | 527–765 ms | 16–37 ms |
| 250 | 5 | 3.72–8.00 s | 482–1811 ms | 1.24–3.24 s | 1.94–2.74 s | 58–202 ms |

Three of the five runs at 250 burners took longer than 5 s. Every phase
stretched by about the same factor: there was no single stall or wait on a child, and the
helper exited with status 3 every time. The stub's 600 polls run in the
shell and are about half the fixture's CPU time. That is why the
2026-12-08 sweep's slow-spawn `PATH` wrappers did not reproduce it: they
delayed only the process starts. On the 2026-11-20 macOS failure the test
also spent about 0.8 s before its `spawnSync` began (fixture workspace and one
`tar`), which fits the same slowdown.

**Cheaper stub tried and discarded.** Recording each poll in a shell array
and writing the log once, instead of appending a line per poll, kept every
assertion. It cut the idle fixture from a 14.0 ms median to 12.0 ms (30 runs
each, interleaved; a no-op `sleep` stub gives 10.7 ms). Under 60 burners the
two versions timed alike (10 runs each: mean 1568 ms unchanged, 1554 ms
changed). The trial was discarded after the 250-burner results above.

**Cause.** The test gives a fixed five-second wall-clock deadline (its own
`spawnSync` `timeout` and Bun's default test timeout) to a fixture whose
work is entirely CPU and process starts: about 14 ms idle on Linux, longer on
macOS. Under aggregate load that work stretches 100 to 500 times. No product
race was found: the helper returned `extract-failed` with 600 polls in every
run that finished.

Nothing in the test or the helper was changed. The ticket that ran this
attempt ruled out a longer timeout, a retry and a skip. What would resolve
it, for a later decision:

- Put the file on the shared shell-fixture budget
  (`setDefaultTimeout(SHELL_FIXTURE_TEST_TIMEOUT_MS)` from
  `tests/unit/firewall-test-support.ts`) and remove the `spawnSync` `timeout`,
  as [0192](0192-firewall-bootstrap-shell-timeout.md) and
  [0983](0983-firewall-root-entrypoint-shell-timeout.md) did for the same
  kind of fixture. This is the recommended option. Pro: it matches the measured cause, and the work has
  nothing to await. Con: it is a longer timeout, so it needs an explicit
  decision.
- Cut the helper's own cost, for example a `for ((…))` loop instead of
  `$(seq 1 600)`, or building the tar arguments without a subshell. Pro: no
  budget change. Con: it saves one or two process starts of about sixteen and
  changes a script shipped in the image, so it only shrinks the margin.
- Keep the deadline and wait for a recurrence. Pro: no test change. Con: the
  fixture remains subject to CPU contention in the meantime. A Linux
  `listing` timeout would confirm the affected parameterization under load.

## Investigation (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0. The recurrence check against
`origin/main` reported open. CPU burners on this host run unpinned.

## Resolution (2026-12-16)

- **Root cause:** The December 11 timings above measured 3.72–8.00 s for finite shell
  work under CPU starvation, including 600 polls. The fixture’s 5 s subprocess cutoff
  could interrupt correct work. The production polling limit is a count, independent of
  the machine’s speed.
- **Fix:** In `migrate-copy.test.ts`, wait for the consumers once (see the review follow-up below), open the log once and
  fail immediately on poll 601. Keep the exact 600 intervals, marker contents, exit code
  and failure classification checks. Use the existing 30 s shell fixture budget for the
  subprocess, below the preload’s 60 s hang watchdog. The measured 8 s runs justify that
  budget. The shipped helper is unchanged.
- **Reproduced:** yes — temporarily inserted `command sleep 5.2` just before sourcing
  the helper to simulate time lost to scheduling.
  `mise run test:logged -- --name copy-before --show-output -- bun test ./tests/unit/migrate-copy.test.ts --parallel=1 --only-failures -t 'a missing'`
  hit `ETIMEDOUT` in both variants (0/2). With the same delay both passed after the fix
  (2/2, 10.96 s total). This exercises the cutoff. The earlier Linux timings
  establish the actual cost.
- **Stress:**
  `mise run test:logged -- --name copy-stress --show-output -- bun scripts/test-under-contention.ts --burners 2 -- bash -ec 'for i in {1..10}; do bun test ./tests/unit/migrate-copy.test.ts --parallel=1 --only-failures; done'`
  passed 10/10 complete owners, 130/130 tests, including 20/20 missing-marker cases.

## Review follow-up (2026-12-16): marker synchronization

- **Finding:** the stub's `wait` on the first simulated poll joined nothing. The
  helper's consumers are process substitutions of the pipeline's `tee`, so they
  are children of that pipeline element, not of the sourcing shell. GNU tar on
  the right of the pipeline can stop at the end-of-archive block before they
  finish, and the 600 instant polls can then end with the surviving marker
  still missing. A late marker would satisfy the post-run assertion, so the
  test could pass while the helper checked only the wrong marker.
- **Fix:** before the first poll is counted, the stub waits (bounded at 2000
  real 10 ms sleeps, exit 98, inside the 30 s shell budget) until
  `extract.status` and the surviving marker hold their complete values. A
  `tar` function inherited by the process substitutions now delays the
  surviving consumer by 0.3 s in both variants, so the race is exercised on
  every run instead of by chance. At poll 600 the stub records which markers
  exist, and the test asserts that only the surviving one did at the
  helper's timeout decision. The 600-interval, exit 99 and marker-content
  assertions are unchanged; the shipped helper is unchanged.
- **Reproduced:** with the readiness wait removed and the delay kept, both
  variants failed on the new decision-log assertion (0/2,
  `bun test ./tests/unit/migrate-copy.test.ts --parallel=1 -t 'a missing'`).
  With it, both passed.
- **Guard mutations:** removing the `listing` branch of the helper's final
  guard failed the `listing` case, and removing the `root` branch failed the
  `root` case (helper restored after each run).
- **Stress:** the same 10-owner command under `--burners 2` as above passed
  10/10 owners, 130/130 tests.

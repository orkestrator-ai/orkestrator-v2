# Concurrent launchers can receive the same stale claimed port

- **ID:** 10270
- **Status:** resolved
- **Date observed:** 2026-12-12
- **Branch base:** `ba5c2c8e33d0ecc2ef2c37db644f0805bd488469`
- **Test:** `--agent-tools-port auto > launchers replacing the same stale claims at the same time each get a different port`
- **File:** `apps/desktop/scripts/dev/agent-tools-port-claims.test.ts:126`

## Observation

`mise run test:logged -- --name review-default-tests -- mise run test` ran with
a process umask of 077. The workspace group had six worker slots and the
desktop Bun suite used two workers. The assertion at line 133 received five
distinct ports from six concurrent claimants in 11.96 ms. The desktop suite
reported 2,469 passes, 15 skips and one failure.

The owning file passed all 13 tests in 326 ms with the same umask and one
worker using `mise run test:files -- ./apps/desktop/scripts/dev/agent-tools-port-claims.test.ts`.
The file also passed all 13 tests with the shell's usual umask of 022. The
failed assertion shows duplicate port selection during simultaneous stale
claim replacement. The specific file-operation interleaving is unconfirmed.

## Resolution (2026-12-16)

- **Root cause.** A launcher could read a stale claim, then rename its live
  replacement out of the way before checking the contents. Another launcher
  could claim the missing file after the first winner had returned its port.
- **Fix.** `agent-tools-port-claims.ts` now takes a per-port process lock
  before comparing and removing a claim. The exclusive link still selects
  the one publisher that can fill a vacant port.
- **Reproduced.** No duplicate in 1,000 pre-fix macOS iterations. The held-lock
  regression did show that the old code replaced a claim during an exclusive
  check. The new test verifies the claim survives and is reusable after unlock.
- **Stress.** All 100 runs passed on macOS with six competing profiles per run.
- **Review follow-up.** A contended retire lock no longer fails the whole
  `auto` choice: that port is skipped and named in the exhausted-range
  message, while an exact `--agent-tools-port` and a launcher that cannot
  release its own claim still fail explicitly. A claim that a launcher from
  an older commit (no lock) moves aside between the locked read and the
  unlink is re-read once it settles instead of escaping as `ENOENT`.

```sh
mise run test:logged -- --name ports-stress --show-output -- bun test --cwd apps/desktop --preload ../../tests/setup-node.ts ./scripts/dev/agent-tools-port-claims.test.ts --parallel=1 --rerun-each=100 --test-name-pattern='replacing the same stale' --only-failures
```

## CI evidence before the fix (2026-12-16)

Run 49760334234, job 153293382350 on #2848, base `44e7ae5c1`. The recurrence check against origin/main reported open. `ORKESTRATOR_TEST_GROUPS=workspace mise run test:full`, three workers, 27,345 passed, 37 skipped and one failed. Five ports for six launchers after 5.90 ms. The one-worker CI rerun passed alone in 310 ms. This is the same observation in 10270 and 10272. The stress command above passed 100/100 again on the repaired branch based on `7da8e2f13`.

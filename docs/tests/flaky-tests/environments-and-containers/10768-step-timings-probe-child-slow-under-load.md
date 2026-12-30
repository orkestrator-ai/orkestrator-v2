# The step-timings probe's nested `bun test` times out on an overloaded host

- **ID:** 10768
- **Status:** resolved
- **Date observed:** 2026-12-30
- **Base commit:** `8bc654a5b`; the run was at `59718b98f`, on branch
  `test-wait-optimization-80530541e1d5-r1`
- **Test:** `step timings report through Bun's deadline hook and stay silent on success`
- **File:** `apps/backend/src/core/diff-base-override.integration.test.ts`
- **Original command:** `mise run test:slow` on a 16-core Linux host at a load
  average of about 130 to 169. The load came from another project's renders.
- **Failure:** the nested `bun test` reached its 10 s limit; the test failed
  after 12.1 s. The runner then read the error's
  `diff-base-override.integration.test.ts:` line as the failing file and called
  it a real failure.
- **Isolated rerun:** the file passed alone (4 of 4).

## Resolution (2026-12-30)

- **Root cause:** the child ran this whole test file to reach one small probe,
  so it loaded the backend first: about 1.3 s of CPU, against a 10 s limit. A
  host that gives a process a tenth of a core misses that with nothing wrong.
- **Fix:** the step timings moved to `apps/backend/src/testing/step-timings.ts`
  and the probe to `step-timings-probe.ts` beside it, which loads nothing else.
  An empty `bun test` run needs about 0.04 s of CPU. The child has no
  deadline of its own any more: it ends by itself, and one that hangs is stopped
  when the test reaches the shared 60 s budget. The probe that must pass no
  longer has a 100 ms deadline either. The assertions stay, and the passing run
  must now also report one passed test. `scripts/test-all.ts` no longer takes a
  quoted file name for the failing file.
- **Reproduced:** yes, with
  `bun scripts/test-under-contention.ts --burners 20 -- bun test ./src/core/diff-base-override.integration.test.ts --parallel=1 -t "step timings report through"`
  from `apps/backend`. The old test failed with the recorded error after 10.2 s;
  the new one passed under the same command (1 of 1 each).

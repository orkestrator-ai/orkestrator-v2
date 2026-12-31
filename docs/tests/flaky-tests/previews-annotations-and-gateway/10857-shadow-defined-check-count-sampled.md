# Shadow root `:defined` check counted after a fixed time

- **ID:** 10857
- **Status:** resolved
- **Date observed:** 2026-11-06
- **Test:** `:defined check is bounded for a…`
- **File:** `apps/desktop/tests/browser-preview-shadow-follow-ups.test.ts`
- **Failure:** fewer checks had run than expected.
- **First recorded in:**
  [6624](../aggregate-validation-runs/6624-transcript-list-preparation-related-false-match.md)

## Resolution (2026-12-31)

- **Root cause:** the test slept for the time four checks should take. On a busy
  machine fewer had run.
- **Fix:** it waits until four checks have run, then 60 ms more to prove that no
  fifth follows. The bound it checks is the same.
- **Reproduced:** yes — with the event loop busy in slices of 60 ms the old test
  failed and the new one passed.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 24 of 24.

# Boot wait tests counted a slow shell start as waiting

- **ID:** 10824
- **Status:** resolved
- **Date observed:** 2026-11-05
- **Test:** `bounded in-container boot wait > a pending shell probe is clipped to the
  remaining overall deadline`, `renews an expired shell wait window and accepts
  readiness in the next exec`, `returns as soon as the current boot is ready, and prints
  what one read would`
- **File:** `apps/backend/tests/container-readiness-boot-wait.test.ts`
- **Failure:** elapsed-time limits of 1,000, 1,500 and 2,000 ms were passed, or the wait
  reported `container-exited`.
- **First recorded in:**
  [5702](../aggregate-validation-runs/5702-five-hour-account-switching-validation.md),
  [6082](../aggregate-validation-runs/6082-x1-preparation-isolated-owners.md),
  [6150](../aggregate-validation-runs/6150-egress-review-aggregate-timing.md),
  [6600](../aggregate-validation-runs/6600-live-head-preparation-owners-vary-with-load.md),
  [6624](../aggregate-validation-runs/6624-transcript-list-preparation-related-false-match.md),
  [9839](../aggregate-validation-runs/9839-environment-deletion-main-merge-validation.md)

## Resolution (2026-12-31)

- **Root cause:** the tests start real shells and compared their total time with
  limits barely above the wait they configured. On a busy machine starting the
  shell alone takes longer than that. The renewal case also let real time run
  against the fake deadline.
- **Fix:** the ready case has a 20 s window and must return within 10 s, so only
  a wait that ignores readiness reaches the limit. The clipped case compares the
  script that was run with the script for the time that was left, with the clock
  held still. The renewal case holds the clock too.
- **Reproduced:** yes — with every shell started 1.6 to 2.1 s late, 5 of the 8
  tests in the old file failed and all 8 in the new one passed.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8.

# Capability qualification cleanup misses the last signal

- **ID:** 10281
- **Status:** open
- **Observed:** 2026-12-12 on base `ae7e3209d0f8d6416ee2a143c05ee8136c2e865e`.
- **Test:** `the cleanup script leaves recovery evidence if an owned session will not stop` in `tests/unit/qa-capabilities-two-machine.test.ts:135`.

In `mise run test`, the root node-only group (one parallel worker)
reported 2,696 passed, 49 skipped and one failure across 220 files.
After 12,327.58 ms the assertion at line 170 saw five of the six expected
signal attempts. The fake worker's third TERM had no matching KILL.

`mise run test:files -- tests/unit/qa-capabilities-two-machine.test.ts`
(one worker) passed all 13 tests in 20.84 s.

Both browser suites were running on the host. The fixture replaces sleep
but still invokes awk in each session probe. Check whether the five-second
fake SSH deadline expired during those probes before the last escalation.
The recorded attempts alone cannot establish that.

## Recurrence on 2026-12-13

On base `ea7fb9c71dc489e354d29b02449dc632933d2203`, `mise run test`
(root node-only group, one worker) reported 2,700 passed, 49 skipped and
one failure across 220 files. The same assertion at line 170 was missing
the third KILL after 13,017.92 ms. The Chromium component suite was
running concurrently. `mise run test:files -- tests/unit/qa-capabilities-two-machine.test.ts`
passed all 13 tests with one worker in 8.02 s. The deadline hypothesis
remains unconfirmed.

## Recurrence on 2026-12-13 at `b509c4a92`

On base `b509c4a92b968b8d2cccad497135cf4f86c97d93`, `mise run test`
(root node-only group, one worker) reported 2,701 passed, 49 skipped and
one failure across 221 files in the aggregate summary. After 12,448.25 ms, line 170 saw five of
six signals. This time the first TERM had no matching KILL. The next two
pairs were complete. The workspace suite was running concurrently.
`mise run test:logged -- --name qa-two-machine --show-output -- bun test ./tests/unit/qa-capabilities-two-machine.test.ts --parallel=1 --only-failures`
passed all 13 tests in 6.64 s. The aggregate runner's subsequent automatic
one-worker rerun of the same file failed (12 passed, one failed in 19.14 s).
That time the second and third KILL were missing after 15,343.02 ms.
A fake SSH deadline during the probes could explain the partial attempts,
but the signal log does not prove it.

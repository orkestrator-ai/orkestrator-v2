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

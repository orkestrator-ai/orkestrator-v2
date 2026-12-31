# Bandwidth meter: connection reset before the answer was queued

- **ID:** 10860
- **Status:** resolved
- **Date observed:** 2026-11-13
- **Test:** `counting link > a reset drops what is queued for the connection and counts
  it as dropped`
- **File:** `e2e/agent-testing/remote-bandwidth-meter.test.ts`
- **Failure:** `expect(after.droppedBytes).toBeGreaterThan(0)` received 0.
- **First recorded in:**
  [9999](../aggregate-validation-runs/9999-seeded-workflow-records-review-mixed-owners.md)

## Resolution (2026-12-31)

- **Root cause:** the test waited until something was queued and then reset the
  connection. The request itself satisfied that. When the answer came late,
  nothing was left in the queue to drop.
- **Fix:** it waits until more is queued than the request.
- **Reproduced:** yes — with the answer 250 ms late the old test received 0 and the
  new one passed.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>` passed 8 of 8.

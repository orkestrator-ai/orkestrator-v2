# Inspector transcript: one wheel tick reported as moving nothing

- **ID:** 10747
- **Status:** resolved
- **Test:** the cases that scroll away with one wheel tick
- **File:** `e2e/InspectorTranscriptHide.spec.ts`
- **Date observed:** 2026-12-30
- **Base:** `c98f6d378`

Found while checking [9976](9976-inspector-follower-stable-end-one-sample.md):
5 of 18 and 1 of 42 runs failed with more workers than cores.

## Resolution (2026-12-30)

- **Root cause:** the limit itself. In the failing trace a single read of the
  gap took 4,880 ms, so the 5 s poll ended after one read. The tick was not
  lost: 72 of 72 traced ticks left the end.
- **Fix:** the poll uses the suite's 30 s assertion limit, and the two waits
  that follow it have hang limits of 30 and 20 s. The assertions are
  unchanged.
- **Reproduced:** yes — by load only, as above. The fix rests on the trace and
  on repeated runs.
- **Stress:** 45 of 45 for the cases and 28 of 28 for the complete owner, at
  the same load.
- **Known limit:** at 4 to 17 times CPU throttling 5 of 18 runs still exceed
  the 120 s test budget. They run out of time; none reports a wrong position.

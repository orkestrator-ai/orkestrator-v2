# Relay timing test: no `relay.slow` record after an earlier slow relay

- **ID:** 10522
- **Status:** resolved
- **Date observed:** 2026-12-22

Test: `an identity relay and a failed leaf report what they observed, not defaults` in
`apps/backend/tests/gateway-relay-compression.test.ts`.

## Observation

- **Branch:** `optimize-data-transfer-90363530e8b7-r1` at `1b6bddee4`, base
  `222101322`.
- **Original command:** `mise run test` (review validation) on an 18-core host
  shared with another worktree's suite. The run hit its 30-minute deadline, so
  it has no complete suite counts.
- **Failure:** `expect(received).toMatchObject(expected)`, "received value must
  be a non-null object", at line 903, after 231 ms.
- **Isolated result:** the owning file passed in the same round's changed-tests
  command.

## Cause

`recordTiming` (`packages/protocol/src/node/open-timing.ts`) writes one
`relay.slow` line a minute for each command and counts the rest. Every relay in
the file used `get_projects`, the timing test included. On a loaded host one of
the earlier relays took over 150 ms and used that line, so the test found none.
The test, not the product, was wrong.

## Fix

The timing test relays `get_environment`, which no other test in the file uses.
Both timing tests also wait for the record, because the gateway writes it when
its response finishes and the client may have the reply first. The fix is in the
commit that adds this case.

## Verification

With a 400 ms relay of `get_projects` placed ahead of it, the old test failed
with the recorded message and the new one passed. `--rerun-each=40` on the old
test failed 39 times, every run after the first. The whole file passes (26
tests).

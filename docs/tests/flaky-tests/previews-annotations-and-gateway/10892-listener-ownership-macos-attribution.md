# Listener ownership on macOS: a running listener is not attributed

- **ID:** 10892
- **Status:** open
- **Date observed:** 2026-11-05
- **Test:** `LoopbackListenerOwnership on this host > attributes a real :: listener and
  refuses another environment`, `… a real 127.0.0.1 listener …`, `same-port listeners on
  loopback and a different interface keep distinct owners`
- **File:** `apps/backend/src/core/previews/listener-ownership.test.ts`
- **Failure:** `unattributed` or `unchecked` where `this-environment` was expected.
- **First recorded in:**
  [4843](../aggregate-validation-runs/4843-e8-recorded-backend-failures.md),
  [6063](../aggregate-validation-runs/6063-prompt-navigator-aggregate-host-load.md),
  [6150](../aggregate-validation-runs/6150-egress-review-aggregate-timing.md)

Taken over from the settled runs [4843](../aggregate-validation-runs/4843-e8-recorded-backend-failures.md),
[6063](../aggregate-validation-runs/6063-prompt-navigator-aggregate-host-load.md)
and [6150](../aggregate-validation-runs/6150-egress-review-aggregate-timing.md),
which hold the commands.

| Date | Host | Result |
| --- | --- | --- |
| 2026-11-05 | macOS | IPv4 `unchecked` in the aggregate, IPv6 `unchecked` when rerun |
| 2026-11-11 | macOS | `::` `unattributed` |
| 2026-11-17 | macOS | `unchecked`: `lsof` did not finish within its 2 s |
| 2026-12-16 | macOS arm64, base `d25af9262` | `::` `unattributed` after 94 ms |
| 2026-12-19 | macOS arm64, base `e451e8e1e` | `::` `unattributed` after 121 ms |

Every rerun alone passed.

## What is known (2026-12-31)

- On Linux the complete owner passed every run under load on the present code.
  Every recorded failure is from macOS. The Linux host had no `lsof`, so the reader
  used `ss`: these runs say nothing about the `lsof` path.
- `unchecked` and `unattributed` are two faults. `unchecked` means that `lsof` ran
  into its 2 s limit. `unattributed` came after about 0.1 s, so `lsof` had
  answered, and its answer did not hold the listener.

**Still missing:** a run on macOS that records, for a failure, the output, exit
status and duration of `lsof`. Without it no fix can be justified.

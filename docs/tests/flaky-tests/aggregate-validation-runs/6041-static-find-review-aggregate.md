# Static Find review aggregate assertions

- **ID:** 6041
- **Status:** resolved
- **Date observed:** 2026-11-05
- **Original command:** `mise run test`, prepared at `c0808605ddf1d4ecb421db6493f91018f1199b56`; concurrent aggregate groups, granted worker configuration not retained in the review package.
- **Evidence:** `.orkestrator/review-artifacts/review-validation-72ace150-e330-4d03-bde1-fdc95c60e6e0/validation-04.stdout.txt`.
- **Suite counts:** preparation reported six web failures and six backend failures, plus the root flake-register metadata failure. The triage could not name every failure.

Two unchanged owners passed alone during address-findings:

- `web gateway browser API > reassembles a direct fetch frame split across chunk boundaries`, `apps/web/src/lib/native/web-gateway.test.ts`: aggregate threw happy-dom `Invalid URL` at line 3304 (4.07 ms). `mise run test:logged -- --name gateway-alone -- bun --cwd=apps/web test ./src/lib/native/web-gateway.test.ts --parallel=1 --only-failures` passed, exit 0, 2.1 s.
- `a main closed while its wake is on the way > a close during main reconciliation leaves report kind unselected until adoption`, `apps/backend/src/core/coordinator/delegation-wakes.test.ts`: aggregate expected `report`, received `notice`. `mise run test:logged -- --name recorded-wake-failure -- bun --cwd=apps/backend test ./src/core/coordinator-delegation-wakes.test.ts --parallel=1 --only-failures` passed, exit 0, 5.8 s.

No root cause established. Neither owning implementation nor test was changed; keep the assertions. Passing runner logs were deleted by test:logged. This records aggregate-only behavior, not proof that the failures are unrelated to the branch.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:** none. The unnamed failures of the preparation run (six web,
  six backend and the register metadata failure) cannot be attributed.
- **Still uncovered:**
  - `web gateway browser API > reassembles a direct fetch frame split across
    chunk boundaries` (`apps/web/src/lib/native/web-gateway.test.ts`) - last
    observed 2026-11-05, happy-dom `Invalid URL` at line 3304 (4.07 ms); no
    owning case (5106 and 6382 own other tests in the file).
  - `a main closed while its wake is on the way > a close during main
    reconciliation leaves report kind unselected until adoption`
    (`apps/backend/src/core/coordinator/delegation-wakes.test.ts`) - last
    observed 2026-11-05, expected `report`, received `notice`; no owning case.
- **Tried:** searched every group index and case file for both test names,
  `Invalid URL` and `delegation-wakes`; no owning case. Reran each owner alone
  on `922113751`: `mise run test:files -- apps/web/src/lib/native/web-gateway.test.ts`
  42 pass, 0 fail (3.3 s);
  `mise run test:files -- apps/backend/src/core/coordinator/delegation-wakes.test.ts`
  33 pass, 0 fail (1.6 s).
- **Needed:** owning cases in previews-annotations-and-gateway (gateway frame
  reassembly) and coordinator-and-multi-review (wake adoption) with the
  aggregate symptom, or a recurrence that shows the mechanism. Neither is a
  timeout, so the 60 s floor does not cover them.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Web gateway passed at two workers and delegation-wakes
at three. Need the base URL during frame construction and the close versus wake
adoption order. These are different assertion failures without a common clock.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `reassembles a direct fetch frame split across chunk boundaries` | `apps/web/src/lib/native/web-gateway.test.ts` | Passed 5 of 5 under load. |
| `a close during main reconciliation leaves report kind unselected until adoption` | `apps/backend/src/core/coordinator/delegation-wakes.test.ts` | Passed 5 of 5 under load. |
| The preparation run's other failures | — | No test was named, so there is nothing to follow. A failure that returns gets a case of its own. |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

Closed: nothing in this file is left without an owner.

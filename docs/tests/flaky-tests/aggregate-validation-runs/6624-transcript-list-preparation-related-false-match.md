# To-do 6280 preparation: five backend and desktop failures triaged related through a comment

- **ID:** 6624
- **Status:** resolved
- **Date observed:** 2026-11-06
- **Original command:** `mise run test` in review preparation, macOS arm64, Bun 1.4.4. It ended incomplete at the 1,800 s group deadline.
- **Commit:** `25ae4c6ea` (branch `transcript-list-rerender-a8a1359db14b-r1`). The branch changes files under `apps/web/`, `e2e/` and `docs/` only; nothing under `apps/backend/`, `apps/desktop/`, `packages/`, `bridges/` or `scripts/`.
- **Evidence:** `.orkestrator/review-artifacts/review-validation-2b207542-6914-4692-aa0f-a2beba88334a/validation-04.stdout.txt` and the review package beside it (preserved, not committed).

## Failing tests

The triage marked all five `related` with the single reason `references-changed-path` (plus `known-flaky` for the first) and `changedPath: apps/web/src/components/chat/NativeChatShell.test.tsx`. None has `imports-changed-file` or `dependency-graph-incomplete`, so the classifier's own import walk reached no changed file. The match is the directory token `apps/web` against the doc comment in `packages/protocol/src/web-annotations.ts:348` ("for example `apps/web`;"), the false match described in [to-do 6601](../../../todo/coordinator-and-multi-review/6601-triage-related-from-a-directory-named-in-a-comment.md). `changedPath` names only the first changed file under that directory.

| Owner | Test | Original failure |
| --- | --- | --- |
| apps/backend/tests/claude-state-signal-integration.test.ts | `hook writers serialize counters and retain a completed turn without any config` (case [1102](../native-agents-and-transcripts/1102-claude-hook-concurrent-counter-snapshot.md)) | `working 7 0` instead of `working 20 0`, 1,168 ms |
| apps/backend/tests/commands-container-exec.test.ts | `GitHub credential helper > removes a token-bearing rewrite an older image or backend left behind` | child status `null` instead of 0, 5,109 ms (the pattern of case [6600](6600-live-head-preparation-owners-vary-with-load.md)) |
| apps/backend/tests/container-readiness.test.ts | `bounded in-container boot wait > renews an expired shell wait window and accepts readiness in the next exec` | `ContainerInitializationError` `timed-out`, 2,023 ms (also in case [6082](6082-x1-preparation-isolated-owners.md)) |
| apps/backend/tests/portable-inputs-stamps.test.ts | `what the home holds decides as much as what the stamp says > a damaged stamp falls back to the copy` | 60 s timeout, `entrypoint failed:` with empty stderr (case [5561](../environments-and-containers/5561-portable-input-stamps-spawn-latency-deadline.md)) |
| apps/desktop/tests/browser-preview-shadow-follow-ups.test.ts | `pins on hosts that attach their shadow root late > the :defined check is bounded for a host that never upgrades` | 2 timed checks instead of 4 within a 120 ms wait, 150 ms |

## Runs alone at `25ae4c6ea`

Each ran through `mise run test:logged` with `--parallel=1`, unless noted. Load is the one-minute average near the run; it stayed between 64 and 79 throughout.

| Owner | Result |
| --- | --- |
| commands-container-exec | pass, 19.8 s |
| container-readiness | pass, 14.4 s |
| browser-preview-shadow-follow-ups (desktop) | pass, 1.7 s |
| portable-inputs-stamps | three logged runs were stopped by the runner's 300 s no-output watchdog: a one-worker parallel run prints nothing until the file ends. A direct serial `bun test --preload ../../tests/setup-node.ts ./tests/portable-inputs-stamps.test.ts` from `apps/backend` passed 50 of 50 in 302.8 s, load about 75. Case 6600 recorded 171 s at load 17. |
| claude-state-signal-integration | fail twice: `working 4 0`, then `working 8 0`; 6 of 7 passed each time, load 75 to 79. Recorded as a recurrence in case 1102. |

## What this shows

- **Established:** no failing test can load changed code, and four of the five owners passed alone with no change. The fifth, the hook-writer case, also fails alone on this host at load above 70, as case 6600 saw at load 67. The hook script and its test are unchanged by this branch.
- **Not established:** the mechanism of any of the five. As in case 6600, load is a correlation.

## Fix

None here. No assertion, deadline or fixture changed: the tests belong to other areas, and a longer deadline on this branch would only hide the condition. The triage false match is to-do 6601.

## Triage (2026-11-15)

Left open. Part of this case is the runner's 300 s no-output watchdog stopping a one-worker `portable-inputs-stamps` run that prints nothing until the file ends, and the hook-writer assertion failed alone at load above 70 (case 1102). Neither is a default test budget; the host load is a correlation, not an established cause.

## Sweep note (2026-12-08)

Reviewed in the 2026-12-08 aggregate-validation-runs flake sweep (base
`922113751`); kept open.

- **Covered:**
  - `hook writers serialize counters and retain a completed turn without any config` (`apps/backend/tests/claude-state-signal-integration.test.ts`): [1102](../native-agents-and-transcripts/1102-claude-hook-concurrent-counter-snapshot.md) (resolved).
  - `GitHub credential helper > removes a token-bearing rewrite an older image or backend left behind` (`apps/backend/tests/commands-container-exec.test.ts`, 5,109 ms with a `null` child status): fixed by `6302f96c6`.
  - `what the home holds decides as much as what the stamp says > a damaged stamp falls back to the copy` (`apps/backend/tests/portable-inputs-stamps.test.ts`, 60 s): [5561](../environments-and-containers/5561-portable-input-stamps-spawn-latency-deadline.md) (environmental). The 300 s no-output watchdog stopped only owner reruns, not the recorded failure.
- **Still uncovered:**
  - `bounded in-container boot wait > renews an expired shell wait window and accepts readiness in the next exec` (`apps/backend/tests/container-readiness.test.ts`, now `apps/backend/tests/container-readiness-boot-wait.test.ts`) - last observed 2026-11-06, `ContainerInitializationError` `timed-out` at 2,023 ms against the test's own 2,000 ms wait; no owning case outside this group (6082 is an aggregate case).
  - `pins on hosts that attach their shadow root late > the :defined check is bounded for a host that never upgrades` (`apps/desktop/tests/browser-preview-shadow-follow-ups.test.ts`) - last observed 2026-11-06, 2 timed checks instead of 4 within a 120 ms wait; no owning case.
- **Tried:** searched every group index for each owning file and test; on
  `922113751`, `mise run test:files -- ./apps/backend/tests/container-readiness-boot-wait.test.ts`
  passed 8 of 8 (2.50 s) and
  `mise run test:files -- ./apps/desktop/tests/browser-preview-shadow-follow-ups.test.ts`
  passed 16 of 16 (0.88 s).
- **Needed:** owning cases in environments-and-containers (boot-wait window
  renewal) and previews-annotations-and-gateway (the `:defined` check's
  120 ms wall-clock window), which can cite these isolated passes; both are
  wall-clock assertions the 60 s floor does not touch.

## Sweep note (2026-12-16)

Open on Linux at `fc552f5`. Boot probes passed the contention exercise. The
desktop shadow owner passed 48/48 over three one-worker runs. Need timer callback
times during the 120 ms assertion and a shell renewal timeline. Neither wait is
controlled by the aggregate watchdog. The complete container-readiness-boot-wait
owner passed three times each on cores 9 and 7 with three burners and one Bun
worker (24/24 on core 7). These are real shell probes against fake Docker.

## Settlement (2026-12-31)

How the tests were run is in the
[group index](0000-index.md#settlement-of-2026-12-31).

| Test | Owner | Now |
| --- | --- | --- |
| `renews an expired shell wait window…` | `apps/backend/tests/container-readiness-boot-wait.test.ts` | Fixed: [10824](../environments-and-containers/10824-boot-wait-shell-start-counted-as-wait.md) |
| `:defined check is bounded for a…` | `apps/desktop/tests/browser-preview-shadow-follow-ups.test.ts` | Fixed: [10857](../previews-annotations-and-gateway/10857-shadow-defined-check-count-sampled.md) |

Every other test this file names is listed under **Covered** in the sweep note
above: fixed, removed, not a flake, or in a case of its own.

The other 5 unit test files named here that still exist also ran under load; all
passed every run.

Closed: nothing in this file is left without an owner.

# Streamed media in Chromium: the browser-launch hook exceeds five seconds

- **ID:** 1108
- **Status:** open
- **Date observed:** 2026-10-25 (first, in [0825](../aggregate-validation-runs/0825-dependency-upgrades-0032-validation.md)); owner case added 2026-10-27
- **Test:** `streamed media in Chromium > (unnamed)` — Bun's name for the suite's `beforeAll` hook, which launches headless Chromium with `chromium.launch`. The suite's one test, `an application page plays and seeks a ranged media capability on the content origin`, then does not run.
- **Owning file:** `apps/backend/src/core/transcript-artifacts/media-stream.browser.test.ts`
- **Earlier aggregate sightings (no owner case until now):**
  - [0694](../aggregate-validation-runs/0694-command-handover-validation.md): "Chromium hook exceeded five seconds"; not rerun.
  - [0801](../aggregate-validation-runs/0801-per-machine-accounts-validation.md): 5,007.24 ms; the owner passed alone.
  - [0825](../aggregate-validation-runs/0825-dependency-upgrades-0032-validation.md): 5,004.69 ms in `mise run test` (backend 11,010 passed, 79 skipped, 5 failed); the owner passed alone with `--parallel=1`.
- **Latest sighting:** the 0247 acceptance verification (2026-10-27) ran `mise run test` on branch `test-temp-directory-4cd0548cf2b5-r1` at `90c9e205a`, macOS 27.0 arm64, Bun 1.4.4, checkout on an external volume, default group reservations. Its report gives the hook as timing out at 5,004 ms in the aggregate, and the owner passing alone on both the branch and `origin/main` at `863b57821`. Its artifact names were not handed over; the numbers here are as reported.
- **Isolated reruns (this record):** `mise run test:logged -- --name media-stream-owner-0247 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/transcript-artifacts/media-stream.browser.test.ts` at `90c9e205a` passed three times (`media-stream-owner-0247`, `-r2`, `-r3`: 1.5 s, 2.7 s, 1.6 s) at host load average 173 to 217, with other worktrees running suites. A plain `bun test` of the same file reported 1 pass, 14 `expect()` calls, so Chromium was found and the test ran rather than being skipped.
- **Hypothesis:** launching Chromium competes with the aggregate's other browser suites and Git-heavy fixtures on a contended host, and the launch sits under Bun's default five-second hook budget. Not established; the hook was never timed in a passing aggregate run.
- **Changes:** evidence only; no assertion, timeout or skip was changed. The branch does not change this test file or the launch; its only change nearby is `TranscriptMediaStreams.dispose()` awaiting its staging root (0247), which is teardown, after the hook. The hook timed out the same way on other branches in 0694, 0801 and 0825, before 0247 existed.
- **Next step:** if it recurs, time the `chromium.launch` call in the aggregate; an explicit launch budget like other Chromium suites use would be the fix to weigh, not a skip.

On 2026-11-02, the shared-logger bridge migration saw this fail once in `mise run test:slow` (5002 ms), run alongside the Electron suite. The owner passed alone at load average 55.

### Resolution — 2026-11-06

- **Root cause:** the suite's `beforeAll` launches Chromium under Bun's 5 s default hook timeout. The sibling suites already give their launch 60 s: `content-server.browser.test.ts` and `content-server.engines.test.ts` (0507, `9f49e5851`). This one did not.
- **Fix:** the `beforeAll` in `media-stream.browser.test.ts` now takes `60_000`, the budget its siblings use. The test is unchanged.
- **Reproduced:** no.
- **Verification:** `mise run test:logged -- --name n0507-engines -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/transcript-artifacts/content-server.engines.test.ts ./src/core/transcript-artifacts/media-stream.browser.test.ts --parallel=2` passed 14 tests with 0 failures. The 26 skips are the Firefox and WebKit engines, which are not installed on this host; Chromium ran.

### Recurrence — 2026-12-22

- **Observed on:** branch `network-access-block-204e4a932e76-r1`, base `27af89592`, macOS 27.2 arm64, Bun 1.5.0. `mise run flaky:recurrence -- 1108` reports that the base contains the fix, so this is a real recurrence. The branch does not change this test file.
- **Command:** from `apps/backend`, `bun test <every src/core/transcript-artifacts/*.test.ts except the engine files> --parallel=3`, while `mise run lint` and `mise run format:check` ran beside it. Load average 27 to 42.
- **Failure:** `(fail) streamed media in Chromium > (unnamed) [60001.04ms]`; 436 passed, 15 skipped, 1 failed. The hook used the whole 60 s budget.
- **Reruns:** the owner alone passed 2 of 2 tests in 2.4 s. The same aggregate without lint and format beside it passed (436 passed, 15 skipped, 0 failed, 58.5 s).
- **Hypothesis:** not established. A launch that takes 2.4 s alone and does not finish in 60 s looks like a launch that hung rather than a slow one, so a larger budget is unlikely to be the fix.
- **Next step:** capture Chromium's launch log (`DEBUG=pw:browser`) in the aggregate to see where the launch stops.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

The owner passed 5 of 5 with three busy processes on its core. The 60 s hang was on
macOS and was not reproduced. Needs Chromium's launch log from a failing run.

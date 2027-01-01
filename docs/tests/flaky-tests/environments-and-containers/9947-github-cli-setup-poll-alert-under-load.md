# GitHub setup's poll-failure alert is not shown in time in the browser aggregate

- **ID:** 9947
- **Status:** resolved
- **Date observed:** 2026-11-12
- **Base:** `acc3d6834cafd02e76729958b25078c7337253b0` (`main`).
- **Observed head:** `83984fd3d` on branch `fix-flaky-tests-400972eda2c6-r1`.
  The fixture's import graph (`e2e/fixture/GitHubCliSetupFixture.tsx`,
  677 modules by `bun build --metafile`) reaches none of the files the branch
  changes.
- **Test:** `GitHub setup retries status and polling failures and rehydrates after reload`
  (`e2e/GitHubCliSetup.spec.ts:3`)
- **Browser:** Chromium, `mobile-chromium` project.

## Symptom

After `Sign in to GitHub` showed the device code, `getByRole("alert")` was
not found within 5 s (line 15, expected `Poll temporarily unavailable`). The
fixture fails the first login poll once, so the alert depends on that poll
having run and its error being rendered.

## Runs

macOS host, 18 cores, shared with other worktrees:

- `ORKESTRATOR_E2E_PORT=1496 mise run test:logged -- --name browser -- mise run test:browser`
  (default workers, load average 11 to 14): failed, alongside
  [9946](../coordinator-and-multi-review/9946-pipeline-flow-collapse-notes-pan.md).
- The owning file alone right after that suite, default workers
  (`--name githubclisetup-alone`): the same case failed again on mobile
  (3 passed, 1 failed).
- `--grep "retries status" --repeat-each=4 --workers=1`: 8 of 8 passed
  (load average about 4).
- The complete owning file with `--workers=1`: 4 passed (13.6 s); with
  default workers, three runs: 4 of 4 passed each time.

## Hypothesis

Unconfirmed. The alert waits on a coordinated poll's interval; on a loaded
page the first poll (or its rerender) can land after the 5 s expectation
budget. Not investigated further in the change that observed it.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. The alert at line 15 is transient: the fixture fails only the first login poll, and `GitHubCliSetup` clears the error on the next successful poll (`setError(null)` in its poll loop, `pollIntervalMs={500}` in `e2e/fixture/GitHubCliSetupFixture.tsx`). A loaded page can show and clear the alert between assertion retries, so a longer budget (`expect: { timeout: 30_000 }` in `e2e/playwright.config.ts`) does not fix a missed transient signal. It also failed with the owning file alone.

## Recurrence during design-canvas merge validation (2026-11-17)

On macOS, branch `image-copy-download-aeea21f2f5ef-r1`, pre-merge head
`085ea46e84781507245c70dff750f6dea3ce1f43`, base
`00a44c9eb581a28cc7c5462eda5028e0f96c68bf`, merging
`e6ab012facd31f0d3acb86a95d5f03b619e25be1`:

- `ORKESTRATOR_REVIEW_VALIDATION=1 mise run test:logged -- --name merge-browser-auto-port -- mise run test:browser`
  scheduled 1,924 component cases with six workers and one retry. The mobile
  polling test's first attempt again missed `Poll temporarily unavailable`
  at line 15, now with a 30 s expectation budget. The complete component and
  public-site workflow ultimately passed (1,342.3 s, exit 0), so the automatic
  retry recovered. Final per-case totals were not retained by the passing
  logged runner.
- `ORKESTRATOR_E2E_PORT=56609 mise run test:logged -- --name merge-github-alone -- bunx playwright test --config e2e/playwright.config.ts e2e/GitHubCliSetup.spec.ts --workers=1 --output output/merge-validation/github-alone`
  passed (37.5 s); its `.last-run.json` reports `passed` and no failed tests.
  The separate output directory preserved the aggregate run's evidence.
- The test is unchanged from the pre-merge head. No assertion, interval,
  timeout or skip was changed. The transient-alert explanation above remains
  consistent with this observation; no product investigation was performed.
- `mise run flaky:recurrence -- 9947 --base 00a44c9eb581a28cc7c5462eda5028e0f96c68bf --registry-ref origin/main`
  reported the case open (registry `e6ab012fac`). The first attempt's trace is
  under `output/playwright/test-results/GitHubCliSetup-GitHub-setu-9e118-and-rehydrates-after-reload-mobile-chromium/`.

## Startup shape review recurrence, 2026-12-08

On reviewed head `06f233aa89c4b769a49a35f9472601419a94ecb0`, with base
`10972e28d61df472c36c53f99c3c8d2dd28a90bc`, the eight-worker preparation
command `mise run test:logged -- --name browser -- mise run test:browser`
reported 2,082 passed, 2 flaky, 2 failed and 166 skipped (19.9 minutes).
The desktop test `GitHub setup retries status and polling failures and
rehydrates after reload` (`e2e/GitHubCliSetup.spec.ts:3`) again missed the
`Poll temporarily unavailable` alert at line 15 within 30 seconds. It
passed on its automatic retry. The preserved diagnostic is
`validation-06.stderr.txt` in review package `review-validation-6ed21dff-ba7e-43c7-9813-a768ec012d45`.

The complete owning file passed (exit 0, 14.1 s) with one worker:

```sh
ORKESTRATOR_E2E_PORT=56429 mise run test:logged -- --name startup-github-owner -- bunx playwright test --config e2e/playwright.config.ts e2e/GitHubCliSetup.spec.ts --workers=1 --output output/playwright/startup-github-owner
```

`mise run flaky:recurrence -- 9947 --base 10972e28d61df472c36c53f99c3c8d2dd28a90bc --registry-ref origin/main`
reported the case open. The existing transient-alert hypothesis fits the
observation. The owning spec and polling fixture kept their existing assertions.

## Recurrence — 2026-12-08

Review of `bc43ee4cb` on base `922113751a` observed this on 2026-12-08.
The recorded command was `cd '.' && mise run test:logged -- --name browser -- mise run test:browser`
with eight Playwright workers. The component suite reported 1,295 passed, 12
flaky, 10 failed, 139 skipped and 786 not run when the command hit its group
deadline. The automatic Playwright retry passed. The review package
`review-validation-c913780b-cf05-4f5c-8918-0a84f28ed906`, `validation-06.stderr.txt`, contains
the original failure and retry. No separate owning-file rerun was recorded.

The mobile case `GitHub setup retries status and polling failures and rehydrates after reload` (`e2e/GitHubCliSetup.spec.ts:3`) could not find the `Poll temporarily unavailable` alert within 30 s (33.9 s total).

The recurrence check against `922113751a` and `origin/main` reported this case open.

## Flaky sweep — 2026-12-08 (stays open)

Base `922113751` (`main`), branch `flaky-sweep-49c7c3bae8fc-r1`; Linux host A, Linux x86_64, 16 cores, rootless Docker 29.9.2, git 2.56.0, Bun 1.4.5. Not reproduced, and the transient-alert explanation is
weaker than the triage note assumed:

- The owning file, `--workers=1`: 4 of 4 passed (14.1 s).
- The polling test with Chromium CPU throttling at 20×
  (`Emulation.setCPUThrottlingRate`, added temporarily after `page.goto`),
  `--repeat-each=6 --retries=0`: 12 of 12 passed (2.5 min).
- The fixture's poll interval cut temporarily from 500 ms to 50 ms, so the
  alert can last only about one interval before a successful poll clears it,
  `--repeat-each=3`: 6 of 6 passed.

The polls run through `startCoordinatedPoll`. Even a 50 ms window was caught
every time, and the 2026-11-17 run missed the alert for its whole 30 s
budget. Both point to the failing poll not running, or its failure being
consumed elsewhere, rather than a missed transient. One candidate is the
component's mount-time `getGitHubCliLogin` resume read, if it lands after
`start_github_cli_login` under load: the fixture fails only the first
`get_github_cli_login` call made while pending, and that read swallows its
error. Nothing was changed. Needed: on the next recurrence, the order and
time of every `get_github_cli_login` call. Recording them in the fixture's
`localStorage` state would show this.

## Recurrence 2026-12-13 (environment lifecycle review fixes)

Review validation of `distributed-env-lifecycle-667c023795f0-r1` (base
7b7788268) ran `mise run test:browser` (2,168 passed, 3 flaky, 3 failed). The
mobile case missed the `Poll temporarily unavailable` alert at its 30 s
assertion and passed on the automatic Playwright retry. The branch changes
environment lifecycle commands, not GitHub CLI setup. On 2026-12-14 the
complete owner passed with one worker, at head b00526991, in a four-owner rerun:

```sh
bun scripts/loopback-network.ts --free-port ORKESTRATOR_E2E_PORT -- bunx playwright test --config e2e/playwright.config.ts e2e/GitHubCliSetup.spec.ts e2e/CoordinatorActions.spec.ts e2e/NativeTranscriptAnnotations.spec.ts e2e/TranscriptArrival.spec.ts --workers=1
```

`mise run flaky:recurrence -- 9947 --base 7b7788268 --registry-ref origin/main`
reported the case open. The order of `get_github_cli_login` calls was not
captured, so the candidate cause above is still unconfirmed.

## Investigation (2026-12-16)

Base `fc552f5ce`, macOS arm64, Bun 1.4.4, Git 2.55.0. The recurrence check against
`origin/main` reported open. CPU burners on this host run unpinned.

## Resolution (2026-12-16)

- **Root cause:** The fixture failed exactly one pending read. The next successful
  pending response cleared the alert, so a delayed observer could miss it for the entire
  remaining assertion window.
- **Fix:** In `GitHubCliSetupFixture.tsx`, pending reads fail until the existing
  Complete sign-in action changes the fixture state. The next poll must still recover,
  clear the alert and survive reload. The unmounted flow remains covered. Only the fake
  service changed.
- **Reproduced:** yes — temporarily delayed the assertion by 1.8 s after the code
  appeared.
  `mise run test:logged -- --name gh-before --show-output -- env ORKESTRATOR_E2E_PORT=29386 bunx playwright test --config e2e/playwright.config.ts e2e/GitHubCliSetup.spec.ts --workers=2 --retries=0 -g 'retries status'`
  missed the alert for 30 s on both layouts (0/2). The same delay passed on both after
  the change (2/2). No delay remains. This reproduces a missed observation without
  assuming which poll failed in the original CI run.
- **Stress:**
  `mise run test:logged -- --name gh-stress --show-output -- bun scripts/test-under-contention.ts --burners 2 -- env ORKESTRATOR_E2E_PORT=29386 bunx playwright test --config e2e/playwright.config.ts e2e/GitHubCliSetup.spec.ts --workers=2 --retries=0 --repeat-each=6`
  passed 24/24 tests across desktop and mobile Chromium, including all 12 polling cases,
  with no retries.

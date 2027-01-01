# The environment-switch timing run's first open of an agent tab never shows its composer

- **ID:** 10221
- **Status:** resolved
- **Test:** `interaction-timing.spec.ts >> environment switch timing`
- **File:** `e2e/agent-testing/interaction-timing.spec.ts:990` (the wait is
  `waitForSwitchEnvironment` in `e2e/agent-testing/environment-switch-timing.ts`,
  called from `performSwitchRun`)

## Observation (2026-12-09)

- **Base:** `c99e02ba0` (`git merge-base HEAD origin/main`), on branch
  `slow-link-performance-5e5b6479d97f-r1` (ui-performance 3004, PL-5).
- **Host:** Linux host A, Intel Core Ultra 9 285H, 16 cores, 62 GiB, Linux
  7.1.8; headless Chromium 159.0.8154.6. Other pipelines shared the host: the
  one-minute load average was between 1.4 and 19.9 at the start or end of
  the failing runs, so load alone does not explain it.
- **Command:**
  `env -u DISPLAY -u WAYLAND_DISPLAY xvfb-run -a mise run timing:interactions -- --environment-switch [--slow-link] --production-renderer --runs 3`,
  with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Playwright runs one worker;
  each invocation is the owning spec alone on a fresh `dev:test` profile.
- **Symptom:** run 1 of 3 records
  `{"interaction":"environment switch","run":1,"kind":"SwitchFixtureNotReady (agent)"}`:
  after a fresh page clicked `switch-a`, the composer of its agent tab `a1`
  did not become visible within the 180 s wait. Runs 2 and 3 then pass, the
  report is written with two runs, and the spec fails on
  `expect(errors, "every run completed").toEqual([])`. The invocation takes
  about two minutes longer than a passing one (the 180 s wait).
- **What is special about run 1:** the setup visits `switch-a` waiting for its
  second agent tab `a2` and sends a chat there, so run 1 is the first time
  any page opens `a1`, and its session is created then. The profile's
  backend log for the before-tree failure shows the bridge did create that
  session (`[bridge.claude] session.created` for `switch-a` after the three
  setup sessions) and no error around it; the reason the composer stayed
  hidden is not in the logs.
- **Runs that day:**

  | Report suffix | Tree | Link | Result |
  | --- | --- | --- | --- |
  | `3eb4514a` | before PL-5 (`03ce820ec`) | slow | passed |
  | `af1b76fb` | PL-5 (`3ca0a885f`) | slow | failed, run 1 |
  | `f04f6332` | PL-5 (`3ca0a885f`; the report names `9b95a3121`, committed after its renderer was built) | slow | passed |
  | `1aa4be5c` | PL-5 (`9b95a3121`) | slow | passed |
  | `92a24ef0` | PL-5 (`9b95a3121`) | normal | failed, run 1 |
  | `df80f4be` | before PL-5 (sources of `03ce820ec`) | normal | failed, run 1 |
  | `e1379967` | before PL-5 (sources of `03ce820ec`) | slow | failed, run 1 |

  Four of seven invocations failed, two on each tree. The failure reproduces
  on the tree before PL-5's `open_environment`, so that change did not
  introduce it.
- **Isolated rerun:** the spec is always run alone; the next invocation on the
  same tree passed all 11 checks (`f04f6332` after `af1b76fb`).
- **Evidence:** reports in the worktree's git-ignored
  `output/interaction-timing/`, launcher logs in `output/3004/`, and the
  `df80f4be` and `e1379967` profile logs in `output/3004/profile-logs/`. Not committed.
- **Next diagnosis:** have `waitForSwitchEnvironment` save a screenshot and the
  agent tab's DOM when it throws, to see whether `a1` shows "Connecting…", an
  error, or a composer hidden behind something. Then compare the renderer's
  `ensure_native_agent_session` answers for `a1` in a failing run 1 with a
  passing one.

## Review validation (2026-12-09)

- **Base:** `c99e02ba0c402d1128360f123031099f24ce8fb7`. The recurrence check
  against the worktree registry found this case open.
- **Commands:** Each used `ORKESTRATOR_HOST_REACHABILITY_CHECK=off xvfb-run -a`
  and one Playwright worker. The production-renderer slow-link command was
  `mise run test:logged -- --name address-slow-link -- mise run timing:interactions -- --environment-switch --slow-link --production-renderer --runs 1`;
  its exact rerun used a new profile. The normal-link command was
  `mise run test:logged -- --name address-environment-switch -- mise run test:agent:environment-switch`.
  The two-run command was
  `mise run test:logged -- --name address-slow-link-two-visits -- mise run timing:interactions -- --environment-switch --slow-link --production-renderer --runs 2`.
- **Result:** All four invocations recorded `SwitchFixtureNotReady (agent)`
  in run 1. The same 180 s composer wait accounted for the only failed
  Playwright test in each invocation. The single-run reports were
  `9768a64e` (10 passed, 1 failed, 1 skipped, 261.6 s), `adfffe83`
  (11 passed, 1 failed, 1 skipped, 259.7 s), and `22c1678d` (11 passed,
  1 failed, 1 skipped, 217.6 s). In the two-run report `7ea3e65c`, run 2
  completed both first visits (11 passed, 1 failed, 1 skipped, 293.6 s).
- **Evidence:** All reports are in `output/interaction-timing/`. Both
  terminal and agent output rehydrated on return and reload in every
  invocation. The harness injected an unknown-command answer for the
  optional first-open seed on reload. Both measured first visits showed
  the complete terminal tail. The failure remains at the first agent
  composer readiness wait.

## Review validation (2026-12-11)

- The observing branch used base `69d1013513d1fd6336385285997d3119fe7fec19`.
  The recurrence check found the case open and its original base an ancestor.
- Both invocations used
  `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name focused-paint-scheduled -- mise run test:agent:environment-switch`
  with one Playwright worker and a fresh isolated profile.
- Report `ba35ba98` recorded `SwitchFixtureNotReady (agent)` in run 1 before
  any measured visit. Playwright reported 11 passed, 1 failed and 1 skipped
  in 265 s. The inactive path passed on return and reload. Logged output is
  under `/tmp/orkestrator-test-run.ZRyYPz/`.
- The retry, report `fd78ddb0`, recorded all first visits, including the
  focused agent's accepted state and connected composer commit. Playwright
  reported 12 passed and 1 skipped in 136 s. Both profiles were reset.

- The slow-link production-renderer projection runs used
  `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=900000 mise run test:logged -- --name focused-paint-causal -- mise run timing:interactions -- --environment-switch --focused-tabs --slow-link --production-renderer --runs 3`.
  Reports `907bca98` and `7fcc11fe` each recorded the readiness error in
  run 1 and verified four dependent round trips in runs 2 and 3. Both kept
  the inactive return and reload checks green. Playwright reported 11
  passed, 1 failed and 1 skipped in each invocation.

## Review validation (2026-12-13)

- The observing branch, `terminal-input-bug-be083ce49e18-r1`, used base
  `132e3f1f8`; `mise run flaky:recurrence -- 10221 --base 132e3f1f8` found
  the case open. The branch changes the renderer's terminal output recovery
  and the terminal transports, not the agent tab or its composer.
- Review preparation's `mise run test:agent:environment-switch` failed
  before Electron started (a downloaded Claude toolchain failed its macOS
  code-signature check). The Address Findings rerun of the same command
  against `0c99667bc` started the profile (`--no-agent-credentials
  --no-host-seed --agent-platforms claude`), and report
  `2026-12-13T21-46-14-135Z-environment-switch-focused-tabs-939b41ae`
  recorded `SwitchFixtureNotReady (agent)` in run 1 before any measured
  visit. Playwright reported 11 passed, 1 failed and 1 skipped (260.9 s).
  The inactive path still passed on return and reload for both the terminal
  and the agent (`terminalComplete`, `agentComplete` and both after-reload
  checks true). Load average was about 5–9. The profile was removed.

## Review validation (2026-12-13, second branch)

- The observing branch, `durable-backend-sessions-2e83a7befd17-r1`, used
  base `f7bfeb4b4`; `mise run flaky:recurrence -- 10221 --base f7bfeb4b4`
  found the case open. The branch moves reviewed prompts, session forks and
  one-shot terminal launches into the backend; the environment-switch
  fixture opens its agent tab directly and does not use those actions.
- Review preparation's `mise run test:agent:environment-switch` against
  `ff966458a` (profile `qa-interaction-timing-f3b4be50`, one run) recorded
  `SwitchFixtureNotReady (agent)` in run 1 before any measured visit, report
  `2026-12-13T22-36-55-957Z-environment-switch-focused-tabs-f3b4be50`.
  Playwright reported 11 passed, 1 failed and 1 skipped. The inactive path
  still passed on return and reload for both the terminal and the agent.
  Load average was about 70 on 16 CPUs (other worktrees' suites were
  running). The profile was removed.
- Address Findings reran
  `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name environment-switch -- mise run test:agent:environment-switch`
  twice on 2026-12-14 against `cb3cb6767` (clean tree), with the load
  average falling from about 41 to about 10. Reports
  `2026-12-14T00-31-49-723Z-environment-switch-focused-tabs-4b3a0e2f` and
  `2026-12-14T00-36-02-024Z-environment-switch-focused-tabs-3345b57b` both
  recorded `SwitchFixtureNotReady (agent)` in run 1 (11 passed, 1 failed,
  1 skipped, in 237 s and 388 s), with the inactive return and reload checks
  true. So on this host it now fails at low load as well. The fixture's
  agent tab is seeded straight into the pane layout as an `agent-native`
  tab and goes through none of the reviewed-prompt, fork or tab-launch paths
  the branch changes.

## Recurrence on 2026-12-16

The isolated `interaction-timing.spec.ts >> environment switch timing` spec
on Linux host A reproduced `SwitchFixtureNotReady (agent)` on run 1, before any
first-visit measurement, on both the clean base `5c9024ac5` (report
`76c10d63`, 425 s) and the initial agent seed (`9c7c18cc`, 454 s).
The final pane feedback fix (`2004e8b8`, 428 s) reproduced the same run 1 failure.
Each invocation had one Playwright worker, 11 passed, 1 failed, 1 skipped.
Runs 2–4 completed, as did the inactive return and reload checks.
`mise run flaky:recurrence -- 10221 --base 5c9024ac5` found the case open.
All three runs used the owning spec in isolation with the same flags.

```sh
env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off \
  ORKESTRATOR_TEST_NO_PROGRESS_TIMEOUT_MS=900000 \
  mise run test:logged -- --name timing8373 -- mise run timing:interactions -- \
  --environment-switch --focused-tabs --slow-link --production-renderer --runs 4
```

Review validation of the same branch reproduced it twice more with
`mise run test:agent:environment-switch` (one run, one Playwright worker,
fresh isolated profile): preparation against `e84eb6f45` (report
`c4dee4d5`, 225 s) and the Address Findings rerun against `7e08cc733`
(report `417e2010`, 226 s, load average about 1–4). Both recorded
`SwitchFixtureNotReady (agent)` in run 1 with 11 passed, 1 failed and
1 skipped, and both kept the inactive return and reload checks true. The
rerun followed the review fix that keeps a first open's establishment
marker through a rejected seed, so that fix does not explain this wait.

## Resolution (2026-12-16)

- **Root cause:** Setup reads a reply in a2 then leaves A without establishing that the result was acknowledged. Saving a1 as the selected tab does not override unread navigation. On a plain sidebar click `EnvironmentRow` requests the finished unread tab and `coordinator-work-navigation` focuses it after hydration. The measured page waited for a composer in the unselected panel.
- **Fix:** In `interaction-timing.spec.ts`, explicitly clear A's fixture unread state after the setup page leaves and before any measurement page loads. This preserves the first opening of a2 in the timed click. No changes to product navigation, deadlines or timing assertions.
- **Reproduced:** yes — base `fc552f5ce`, Linux, reachability check off, one worker, fake model. `env -u DISPLAY -u WAYLAND_DISPLAY mise run test:logged -- --name switch-probe -- mise run test:agent:environment-switch` failed run 1 (report `70d778c6`, `/tmp/orkestrator-test-run.Gl18hM`). A temporary DOM probe 10 seconds after the click found a1 unselected, a2 selected and the only textbox in a2. A separate experiment selecting a1 in setup and verifying its persisted selection still failed (`97202ebd`, `/tmp/orkestrator-test-run.FkD0ER`). Both recorded 11 passed, one failed and one skip. Removed both probes.
- **Stress:** With `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`, ran `env -u DISPLAY -u WAYLAND_DISPLAY mise run test:logged -- --name switch-read -- mise run test:agent:environment-switch` twice in overlapping fresh profiles (second log name `switch-read-two`). Both passed first run, 12 passes and one existing skip each (`17957445`, 136.7 s and `fdee4a9c`, 138.6 s). Both measured the unvisited chat composer and seeded row, and both verified inactive terminal and agent results on return and reload. Profiles reset.

## Follow-up evidence (2026-12-16, review round 1)

- **More passes:** Multi Review judged three passes thin against the 4-of-7
  failure rate recorded on 2026-12-09. Since 2026-12-11, though, every
  recorded invocation before the fix failed run 1 (nine in a row, at load
  averages from about 1 to 70). Address Findings ran
  `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name switch-evidence-<n> -- mise run test:agent:environment-switch`
  three more times in sequence, each on a fresh isolated profile, against
  `2b2c148fc` (the fix plus test-only follow-ups). All three passed (124.8 s,
  127.3 s and 135.4 s), with reports `6a3f3955`, `9406f53c` and `f0e10895`.
  Each recorded no errors, and the inactive terminal and agent checks were
  true. Load average was about 45–75 on 16 CPUs, because other worktrees'
  suites were running. That makes six passes in a row after the fix (with
  the two stress runs and the review validation run), against a pre-fix run
  of consistent failures.
- **Product behaviour:** the spec dismisses the setup reply's unread result
  rather than exercising it. The product side now has its own test,
  `a result that lights the badge after the user has left stays unread until
  shown again` in `apps/web/src/hooks/useUnreadEnvironmentSync.test.tsx`. It
  pins the current contract: the user read the reply on screen, but the
  finish that lights the badge arrives after they left. The badge stays, the
  next plain open goes to that session's tab (`finishedUnreadTab`), and
  showing that tab's finished result clears the badge. Whether such a finish
  should count as already seen is a product question. Neither this case nor
  this test changes the behaviour.

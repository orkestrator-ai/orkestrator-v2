# Live paused interactions: Codex cases incomplete in a combined run

- **ID:** 9898
- **Status:** open
- **Date observed:** 2026-11-06
- **Base commit:** `110103980` (origin/main) under branch `agent-updates-83314c263ef1-r1`, Codex CLI 0.167.0, Claude CLI 2.1.319, OpenCode 1.19.5.
- **Test:** `a paused question and approval wait past ten minutes on every provider, then resume`.
- **File:** `e2e/agent-testing/paused-interactions-live.spec.ts`.
- **Original command:** `ORKESTRATOR_AGENT_TEST_PROFILE=qa-1031-upgrade ORKESTRATOR_AGENT_TEST_LIVE_PAUSED_INTERACTIONS=1 ORKESTRATOR_AGENT_TEST_PAUSE_PROVIDERS=claude,codex,opencode ORKESTRATOR_AGENT_TEST_PAUSE_WAIT_MS=1000 ORKESTRATOR_AGENT_TEST_PAUSE_MODELS=codex=gpt-6.1-sol,opencode=opencode-go/deepseek-v4.1-flash mise run test:logged -- --name qa-1031-pause -- bunx playwright test --config e2e/agent-testing/playwright.paused-interactions.config.ts --workers=1`, against a signed-in `dev:test` profile.
- **Workers:** one Playwright worker; six live sessions (Claude, Codex, OpenCode; one question and one approval each) in one test.
- **Failure:** all six requests were raised and both Claude cards paused; pausing the Codex question card then failed: after `Resume countdown` the backend's `hold.heldAt` stayed set past the 5 s `expect.poll` (`Timeout 5000ms exceeded while waiting on the predicate`). Suite: 1 failed, 2 passed (51.6 s). A Codex-only rerun (`ORKESTRATOR_AGENT_TEST_PAUSE_PROVIDERS=codex`) then completed the question case (raised, paused, pending after a minute, answered, finished with the answer) but left the approval `incomplete` after it was answered (6.0 min), as 1020 recorded on 2026-10-30.
- **Isolated reruns:** `ORKESTRATOR_AGENT_TEST_PAUSE_CASES=codex-approval` alone passed (43.4 s); `ORKESTRATOR_AGENT_TEST_PAUSE_PROVIDERS=claude,opencode` passed all four cases (41.1 s).
- **Hypothesis:** not established. Both symptoms involve Codex cards when another Codex case shares the run: the hold clearing after a resume and the approval's continuation after the answer. Neither touches code the 2026-11-06 upgrade changed (the hold path is unchanged; the upgrade only added the optional `humanRequired` and `toolHints` fields). Reproduce with two Codex cases in one run before fixing.
- **Related:** 1031 (retired 2026-11-14) task 9, `git show dc90609bf:docs/todo/agent-engines/1031-provider-upgrade-2026-11-06.md`; 1020 (retired 2026-11-13) "Review repair and signed-in evidence", `git show 17d28238c:docs/todo/agent-engines/1020-provider-upgrade-2026-10-30.md`.

## Triage note (2026-11-15)

Left `open` by the Playwright default-deadline triage. Besides the 5 s `expect.poll` on `hold.heldAt`, the case records a Codex approval left `incomplete` after it was answered, a wrong state with an unestablished cause. The 2026-11-15 `expect: { timeout: 30_000 }` change inherited from `e2e/agent-testing/playwright.browser.config.ts` is not claimed as a fix.

## Sweep note (2026-12-08): not rerun, stays open

Not rerun in the native-agents flake sweep: every case runs real Codex,
Claude and OpenCode turns, and the sweep was limited to fake or loopback
models. The spec changed since the observation only in `5e04db61d` (#2421,
sentence-case labels), which is not a fix. Needed to close: with the user's
approval for paid turns, a run with two Codex cases in one combined run (as
the hypothesis above says) that keeps the Codex bridge log and the
`hold.heldAt` reads around the failing `Resume countdown`.

## Sweep note (2026-12-16)

Base `fc552f5ce`. Checked the opt-in and outcome collection in `paused-interactions-live.spec.ts`. Every case uses a billed turn and the real CLI's continuation after the hold. Zero live runs because this build excludes sign-ins and billed turns. Still open pending an authorized combined run with both Codex cases, recording the hold transition, response acknowledgement and final turn status to separate a delayed resume from a failed continuation.

## Sweep note (2026-12-30): still open

Base `c98f6d378`, Linux arm64, Bun 1.5.0.

**Not run.** The case needs signed-in providers and paid turns, which were out
of scope for this sweep. It stays open for that reason only; nothing here says
whether it still fails.

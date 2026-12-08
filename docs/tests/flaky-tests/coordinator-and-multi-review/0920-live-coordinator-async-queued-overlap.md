# Live coordinator async scenario misses the busy, pending and queued overlap

- **ID:** 0920
- **Status:** open
- **Date observed:** 2026-10-25
- **Test:** `live coordinator > delegation on codex is asynchronous: async launch, queued prompt before mail, one carrier, one silent-worker notice, repeated reads refused`, check `queued-before-mail`.
- **File:** `e2e/agent-testing/coordinator-live.spec.ts` (`asyncCase`), judged by `evaluateAsyncScenario` in `apps/desktop/scripts/dev/coordinator-live-delegation.ts`.
- **Original command:** `mise run test:logged -- --name coordinator-live-others -- mise run test:agent:coordinator --credential-source codex --credential-source opencode --credential-source pi --credential-source cursor --credential-source grok --scenario async --scenario status`, on macOS with Codex 0.162.1, while other worktrees ran their suites (load average about 50).
- **Failure:** `queued-before-mail: queued accepted true; busy with the report pending and the prompt queued false; queued row 3, report carrier row 4`. The queued prompt did run before the report, but no harness read (every two seconds) saw the busy turn, the pending report and the queued prompt at once, so the overlap the check exists for was not proven. Every other async check passed, the tile checks included.
- **Evidence:** run `qa-coordinator-2026-10-25T16-31-13-066Z`, profile `qa-coordinator-codex-8c649490`, `coordinator/codex-async.json` and its Playwright trace (local, ignored).
- **Isolated rerun:** `mise run test:agent:coordinator --credential-source codex --scenario async --scenario status` (run `qa-coordinator-2026-10-25T17-24-05-562Z`) passed every check, `queued-before-mail` included ("busy with the report pending and the prompt queued true").
- **Hypothesis:** on a loaded host the busy turn's three reads, or the reporter's turn end after the finish gate, can complete between two harness reads, so the three conditions are never sampled together. Codex passed the same check on 2026-10-18 and Claude, OpenCode, Cursor and Pi passed it on 2026-10-25. Nothing in the check or its timing was changed. If it recurs, lengthen the busy turn (more sequential reads) rather than loosen the check.

## Triage note (2026-11-15)

Not changed. `queued-before-mail` decides overlap by sampling the harness every two seconds, which is a timed check. A deterministic version would record the busy-turn, pending-report and queued-prompt transitions from an event log or the backend's own journal, rather than hoping one sample sees all three. That is a harness redesign for a live-agent spec this sweep cannot run. Stays `open`.

## Sweep note (2026-12-08): not run, still open

The scenario drives real provider turns (`--credential-source codex`), which
are paid calls; this sweep runs only fake or loopback models, so it was not
run and the 2026-11-15 triage still stands. The check `queued-before-mail` in
`evaluateAsyncScenario` (`apps/desktop/scripts/dev/coordinator-live-delegation.ts`)
still judges the overlap from two-second harness samples. Closing this needs
that check to read the busy-turn, pending-report and queued-prompt
transitions from a record the backend keeps (its dispatch journal or the
conversation's agent-mail history) instead of sampling, then a live run with
the user's approval for the provider calls.

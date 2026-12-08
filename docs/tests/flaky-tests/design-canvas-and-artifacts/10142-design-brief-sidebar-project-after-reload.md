# Image brief test: sidebar project row absent after reload

- **ID:** 10142
- **Status:** open
- **Date observed:** 2026-12-08
- **Test:** `an image brief drains after enqueue acknowledgement and fallback failure while inactive`
- **Owning file:** `e2e/agent-testing/design-canvas.spec.ts` (the first `select(env)`
  after `page.reload()`, line 683), through `ensureProjectExpanded` in
  `e2e/agent-testing/sidebar-project.ts:17`.
- **Base:** `922113751` (`main`), branch `20261208-004236-320feaa13e4c` with
  this sweep's spec changes (they do not touch this step).
- **Host:** Linux (omarchy-hp, 12 cores), headless, credential-free; other
  worktrees' suites were running (load average 18.9, 29.7 and 28.0 over 1, 5
  and 15 minutes, read about 15 minutes after this run).
- **Command:** `ORKESTRATOR_HOST_REACHABILITY_CHECK=off mise run test:logged -- --name design-isolated-N -- mise run test:agent:design:isolated --no-agent-credentials --no-host-seed --agent-platforms codex`
  (run 5 of this sweep, one worker, a fresh disposable profile).

## Failure

`expect(locator).toBeVisible() failed` for
`getByRole('button', { name: 'Expand project origin' }).or(getByRole('button', { name: 'Collapse project origin' }))`
after 30 s (`element(s) not found`): after the reload, the sidebar showed no
row for the fixture project within the helper's 30 s. The suite reported
1 failed and 4 passed in 5.3 min. The test's trace passed the 64 MiB
sanitization limit and was removed at teardown, so only the error text was
kept.

## Reruns

The complete unchanged owner passed this test in the same sweep's runs 2, 4
and 6 with the same command (run 4: all five tests, exit 0, 214.2 s). The
cause is unconfirmed: the step waits for the sidebar to hydrate the project
list after a reload, and the host was loaded, but no measurement shows where
the 30 s went. Nothing was changed.

**Next step:** on a recurrence, keep the failing attempt's trace (it is
usually larger than the sanitizer's 64 MiB bound for this test) or record the
`get_projects` response time at the reload, to tell a slow backend read from
a sidebar that never rendered the row.

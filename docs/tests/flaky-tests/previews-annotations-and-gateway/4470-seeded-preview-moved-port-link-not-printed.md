# Seeded preview check 2 never finds the moved server's address in the terminal

- **ID:** 4470
- **Status:** resolved
- **Date observed:** 2026-11-04
- **Test:** `2. with both servers running each environment opens only its own, and a moved server is offered as a move`
- **File:** `e2e/agent-testing/service-preview-seeded-electron.spec.ts:631`
- **Original command:** `ORKESTRATOR_AGENT_TEST_RUN_ID=seeded-3230-final mise run test:logged -- --name seeded-electron-final -- bunx playwright test --config e2e/agent-testing/playwright.electron.config.ts service-preview-seeded-electron.spec.ts`
- **Worker configuration:** Bun 1.4.4 on macOS 27.0 arm64, one Playwright worker, the owning file alone (Electron with a disposable agent-test profile). Other work on the host at the time was not measured.
- **Failure:** after 59.87 s, `the dev server prints http://127.0.0.1:59801/`, `Timeout 60000ms exceeded while waiting on the predicate`, last state `not printed yet`. Suite counts: 1 passed, 1 failed, 4 skipped (serial).
- **Isolated rerun:** the same command on the same commit (`b666f15fc`) then passed five times in a row, 6 passed each. Across that branch's runs with the fix, nine of ten passed.
- **Evidence:** `output/agent-testing/seeded-3230-final/electron/` in the worktree (git-ignored; `results.json`, `error-context.md`, `electron-diagnostics.txt`, trace). The diagnostics hold only environment B's expected `target-unverified` refusals, and no terminal contents, so they do not show what the server printed.
- **Hypothesis (unconfirmed):** `freePortPair` checks that port N+1 is free, then the check presses **Run** much later. N+1 is in macOS's ephemeral range (49152–65535), so something else on the host could take it; the fixture server would then move on to N+2, and the spec, which looks only for N+1, would wait out its 60 s. Alternatively the address was printed but was not in the terminal viewport, the only rows `terminalLinkPoint` reads. Neither was observed.
- **Related change:** found while qualifying 3230. The failing step is before any restart, and starting a server and reading its terminal do not go through `acquireTarget`, which is the only path that change alters.

## Triage note (2026-11-15)

Not changed. Recorded failure: a dev server's port line not printed within 60 s once in ten runs. Electron specs and their configs were not run or edited in this pass (shared with other groups, and unverifiable here); no spec-local explicit signal could be justified without a live reproduction. Stays `open`.

## Sweep note (2026-12-08)

Stays `open`. Checked by the flake sweep of this group on `main` at `922113751`: `mise run flaky:stale -- --group previews-annotations-and-gateway`, then the commits after the last observation.

- **Checked:** The owning spec changed only in #2421 (label casing) after the last observation.
- **Tried:** Not run in this sweep: it is a real-stack Electron case, which needs a disposable `dev:test` profile and many minutes of a shared host per whole-file run, and the sweep spent its runs on the cases it could reproduce at unit and component level (10081, 10123, 1310).
- **Needed:** the terminal's printed address in a failing run, to test the hypothesis that another process took port N+1 and the fixture moved to N+2.

## Resolution (2026-12-16)

Linux, base `fc552f5ce`, `ORKESTRATOR_HOST_REACHABILITY_CHECK=off`. Headless Electron, one Playwright worker.

- **Root cause:** B tries the next four ports. The old probe closed N+1 before setup and the terminal lookup accepted only N+1. A later listener forced B to N+2, leaving the poll blind to its URL.
- **Fix:** Parse the fixture's Local URL from B's terminal in place. Only its port and coordinates leave the renderer. Check the fallback range, the exact move action and saved port, and both servers' identities.
- **Reproduced:** yes — temporarily listen on entryPort + 1 after selection in beforeAll and hold that server through the move. `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --grep '1. the browser button|2. with both servers'` gave 1 pass, 1 failure (move 0/1, 60 s URL poll, `/tmp/orkestrator-test-run.0aGTdZ/electron.log.gz`). This demonstrates a sufficient cause. The original run did not record the actual port.
- **Stress:** `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --repeat-each=2` with the same blocker passed 12/12 (2/2 moves, 190 s). Removed the injection. Without it, a separate startup failed (9902), then `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-check-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --repeat-each=2` passed 12/12 (237.9 s).
- **Final concurrent run:** `env -u DISPLAY -u WAYLAND_DISPLAY ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1 ORKESTRATOR_AGENT_TEST_RUN_ID=seed-own-f848 mise run test:logged -- --name electron --show-output -- bunx playwright test --config e2e/agent-testing/playwright.electron-headless.config.ts service-preview-seeded-electron.spec.ts --workers=1 --repeat-each=2` passed 12/12 (194.9 s) with separate Vite caches for the two suites, under host load above 30.

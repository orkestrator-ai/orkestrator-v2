# The failed-turn live spec's Codex case does not open the mobile sidebar

- **ID:** 10608
- **Status:** open
- **Date observed:** 2026-12-29
- **Base commit:** dd53e5cd7e9c94f88ca832bbc43d4dff956a0eec
- **Test:** `failed native turns ring the right bell > codex: refused, stopped, bridge-killed and restarted turns`, in its `refused` case.
- **File:** e2e/agent-testing/failed-turn-bell-live.spec.ts (`viewUnreadCodexResult`), through `sidebarNavigator` in e2e/agent-testing/slash-command-live-support.ts.
- **Original command:** the spec's local run from [agent-testing.md](../../../development/agent-testing.md) with all four platforms, on macOS with an isolated profile. Opt-in, so no default suite runs it.
- **Worker configuration:** one Playwright worker, while a second profile's container run of the same spec was finishing.
- **Failure:** `expect(locator).toBeVisible() failed` after 30 s: neither "Expand project origin" nor the environment's row appeared. The page snapshot shows the mobile shell with "Open projects and environments" still unpressed.
- **Isolated rerun:** the Codex and OpenCode cases alone, in the same profile, passed (all four Codex cases). One failure in two runs.
- **Likely cause (from the code, not reproduced):** the case narrows the viewport to 390 px and navigates at once. `sidebarNavigator` counts the drawer's toggle once; if the desktop sidebar is still mounted, its row satisfies the first wait, the count is 0, and the drawer is never opened once the mobile shell replaces it.
- **Suggested fix:** in `viewUnreadCodexResult`, wait for "Open projects and environments" to be visible after `setViewportSize`, before calling `open()`.
- **Disposition:** open. Found by ork-1207, which does not touch this path.

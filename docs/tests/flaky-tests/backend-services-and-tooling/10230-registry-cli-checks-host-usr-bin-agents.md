# Command-registry CLI checks saw the host's agent CLIs through a hard-coded `/usr/bin:/bin`

- **ID:** 10230
- **Status:** resolved
- **Date observed:** 2026-12-08 (flake sweeps #2722 and #2723), reproduced
  2026-12-09 on omarchy-hp.
- **Base:** `c99e02ba0` (`main`).
- **Tests:** `Electron backend command registry > reports managed AI CLIs in
  priority order and falls back when none are installed` and `Electron backend
  command registry > logs managed, PATH, and missing host-tool sources once per
  command context` (`apps/backend/tests/commands-registry-tools.test.ts`).
- **Failure:** `expect(received).toBe(expected)`, expected `false`, received
  `true`: `check_any_ai_cli` at line 803 and `check_claude_cli` at line 871.
  Both tests failed every run on omarchy-hp, in the default suite and alone;
  GitHub CI passed them at `da4296984`.
- **Original command:** `mise run test` (workspace group) in both sweeps; the
  aggregate runner's isolated rerun of the file failed the same way.
- **Isolated rerun:** `bun test tests/commands-registry-tools.test.ts` (from
  `apps/backend`) → 31 pass, 2 fail. Not a flake: a host dependency.

## Resolution (2026-12-09)

- **Root cause:** the fixture set `PATH` to `<fixture dir>:/usr/bin:/bin`.
  `/usr/bin:/bin` is there only so `commandExists` can spawn `which`, but it
  also exposes every agent CLI the host has installed there. omarchy-hp has
  executable `claude`, `codex` and `pi` in `/usr/bin`, so "no CLI installed"
  read as installed, and removing the fixture's `claude` still left
  `/usr/bin/claude` on the PATH.
- **Fix:** a test helper, `fixtureLookupPath`, builds the PATH from the
  fixture's own directories plus a directory holding only a symlink to the
  host's `which` (found on the PATH the test process started with). All four
  tests in the file that appended `/usr/bin:/bin` use it. Every assertion is
  unchanged; no product code changed, so the backend's own PATH handling and
  detection are as before.
- **Reproduced:** yes, 2 of 2 failing on every run before the fix under both
  Bun 1.4.0 and the pinned 1.4.4.
- **Stress:** `mise exec -- bun test tests/commands-registry-tools.test.ts`
  (from `apps/backend`) 15 of 15 runs passed, 33 tests each; Bun 1.4.0 also
  passed. `mise run test:files -- apps/backend/tests/commands-registry-tools.test.ts`
  passed (33 pass).

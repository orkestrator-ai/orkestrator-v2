# Virtuoso upward hold fails against a stale patched install

- **ID:** 10202
- **Status:** resolved
- **Date observed:** 2026-12-08
- **Test:** `patched Virtuoso upward compensation > within hold with animation frames paused`
- **File:** `apps/web/src/lib/transcript-scroll/virtuoso-cancellation.test.tsx`
- **Base commit:** `0e8d38a5f` (`main`), observed on the ui-performance 2005
  branch (PR #2714) after its merge of `origin/main` (`c3bc27494`).
- **Original command:** `mise run test`; the workspace group failed, and the
  runner's own rerun of the file alone
  (`bun test ./src/lib/transcript-scroll/virtuoso-cancellation.test.tsx --only-failures --parallel=1`
  in `apps/web`) failed the same case.
- **Worker configuration:** the default workspace group (two web workers),
  then one worker for the rerun.
- **Failure:** `expect(received).toBe(expected)`, Expected `true`, Received
  `false`: no `timeout (1000 ms)` was pending 60 ms after the upward scroll.
  1 of 17 failed, alone as well as in the group.
- **Suite counts:** 16 pass, 1 fail for the file; main's CI was green.

Not a timing flake, and neither the product code nor the test setup was at
fault: the failing checkout was linking a react-virtuoso installed with the
patch as it was before #2703.

## Resolution (2026-12-08)

- **Root cause:** a stale dependency install. #2703 (flake
  [0793](../web-ui/0793-live-tool-group-overscan.md)) changed
  `patches/react-virtuoso@4.18.19.patch` to keep the scroll direction "up"
  until two frames have run, or for a second without frames, and added the
  three `... with animation frames paused` cases that pin it. `bun.lock` names
  a patch by its path only, and Bun's isolated store names the patched
  package's directory (`react-virtuoso@4.18.19+ab9c01e4ccdf52df`) without the
  patch content (only the `.bun-tag-*` file inside it changes). The PR #2714
  worktree had installed at 09:22, before #2703 merged at 09:28, and merged
  main later without reinstalling, so nothing told it to: its
  `node_modules/react-virtuoso/dist/index.mjs` held no "upward compensation"
  patch code (files dated 2026-11-08). With the old patch the direction falls
  back to "none" 50 ms after the scroll, so the 1000 ms fallback timer the
  case expects is never armed and the size change is not compensated. The two
  other cases expect exactly that and pass, which is why only this one failed.
  This checkout, installed after #2703, passed the file 20 of 20 alone and
  48 of 48 with 16 copies running at once before any change.
- **Fix:** a guard-stage check, `patched-dependencies`
  (`tests/source-guards/patched-dependencies.ts`, wired into
  `scripts/guards.ts`, fixtures in
  `tests/unit/patched-dependencies-guard.test.ts`). It checks linked installs
  against the patched hunks and reports version mismatches and files that
  should have been deleted. `mise run test` checks before the suites start,
  `mise run test:files` checks the selected suites before launching Bun,
  and the cancellation test runs the Virtuoso check when invoked directly.
  For a standalone run after a patch change, refresh the install with
  `mise exec -- bun install --frozen-lockfile` first. The guard ignores
  unlinked store entries because Bun leaves entries a lockfile no longer names.
- **Reproduced:** yes — a throwaway worktree installed at `ae6826d0d`
  (`f24c6bdff^`, before #2703) with `bun install --frozen-lockfile`, then
  checked out at `0e8d38a5f` without reinstalling, failed exactly this case
  (16 pass, 1 fail, `Expected: true, Received: false`) with the runner's
  rerun command. In that state the original added-line guard failed with
  `dist/index.mjs lacks 24 of the 67 lines` and `dist/index.cjs lacks 1 of
  the 1 lines`. After `bun install --frozen-lockfile` (which installed one
  package, react-virtuoso) the guard passed and the file passed 17 of 17.
- **Review verification.** The focused runner rejected a disposable copy of
  the installed Virtuoso runtime bundles with the pre-#2703 patch before
  launching Bun. Restoring the current bundles let the fixture run. With the
  current install, the real cancellation file passed all 17 cases in each of
  20 direct runs.
- **Stress:** on `0e8d38a5f` plus this change, the runner's rerun command
  (`bun test ./src/lib/transcript-scroll/virtuoso-cancellation.test.tsx --only-failures --parallel=1`
  in `apps/web`) passed 20 runs of 20 in a row (17 of 17 each);
  `bun scripts/test-under-contention.ts -- bun --cwd=apps/web test ./src/lib/transcript-scroll/virtuoso-cancellation.test.tsx --rerun-each=20`
  passed 340 of 340 (6 burners on core 15, 17.8 s); and the web package's
  workspace group with the file inside it,
  `mise run test:logged -- --name web-workspace-group -- bun run --cwd apps/web test:workspace`
  (two workers), passed with exit 0 in 205 s. The runner deletes a passing
  run's output, so its test counts were not kept.

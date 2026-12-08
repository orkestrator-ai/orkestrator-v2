# Build pipeline agent settings: preload hook timed out in the aggregate run

- **ID:** 10010
- **Status:** resolved
- **Date observed:** 2026-11-23
- **Base:** `307d19317`.
- **Observed branch:** `upgrade-packages-0a3b6266bb77-r1`, a dependency-upgrade batch that does not touch this file or the preloads (`tests/register-dom.ts`, `tests/setup.ts`).
- **File:** `apps/web/src/lib/build-pipeline-agent.test.ts`
- **Test:** `(unnamed)`: Bun reported `a beforeEach/afterEach hook timed out for this test` after 5,001.84 ms. The file declares no hooks of its own, so the hook is one of the `apps/web` preloads named in `apps/web/bunfig.toml`.
- **Original command:** `mise run test:logged -- --name full-suite-2 -- mise run test`. Other worktrees held test slots at the same time; the runner queued its reruns behind them.
- **Suite counts:** The web package reported 16,055 passed, 10 skipped and 1 failed across 1,146 files.
- **Load evidence:** In the same window the backend group logged `[storage] operation.slow ... commitMs=5020`, a SQLite commit that alone took five seconds, which points at host-wide I/O pressure rather than this file.
- **Isolated rerun:** The aggregate runner reran the file alone (`PASSED ALONE`, 5.7 s); it passed 14 of 14 tests.
- **Aggregate evidence:** `orkestrator-test-run.0gcS1v/workspace-web-backend-desktop-web-public-cli-protocol-toolchain.log.gz` and `orkestrator-test-run.0gcS1v/rerun-apps-web-src-lib-build-pipeline-agent-test-ts.log.gz` in the host temporary directory.

The cause is unconfirmed. The hypothesis is a shared preload hook (DOM registration or a global reset in `tests/setup.ts`) stalling on I/O under contention. Before raising any budget, reproduce under load and find which preload hook ran past five seconds.

## Investigation (2026-12-08)

The hook is identified and the failure reproduced; resolved below.

- **Which hook.** The `(unnamed)` test is how Bun 1.4.4 reports a preload
  `afterAll` that ran past its budget (checked with a throwaway preload in
  `/tmp`: a slow `afterAll` prints `(fail) (unnamed) … a beforeEach/afterEach
  hook timed out for this test` while every test passes; a slow `beforeEach`
  fails the named tests instead). The `apps/web` preloads have three
  `afterAll` hooks, all synchronous filesystem cleanup: `removeGitConfigDirectory`
  (`tests/isolate-git-config.ts`), `removeWorktreeDirectory`
  (`tests/isolate-worktree-dir.ts`) and `leavePrivateTmpdir`
  (`tests/isolate-tmpdir.ts`, which also scans `/proc/*/cmdline` when the
  private directory is not empty). `tests/register-dom.ts` registers no hook.
- **Why 5 s and not the 60 s floor.** Bun fixes a hook's timeout when the hook
  is registered. `tests/setup.ts` imports the three isolation modules before
  `./default-test-timeout`, so their `afterAll` hooks are registered before
  `setDefaultTimeout(60_000)` runs and keep Bun's 5 s default. The
  `beforeEach` hooks in `setup.ts` are registered after it and get 60 s.
  Throwaway preload in `/tmp` (Bun 1.4.4): an async 6 s `afterAll` registered
  before `setDefaultTimeout(60_000)` failed at 5,004.91 ms; the same hook
  registered after it passed, with and without `--parallel`.
- **Reproduced:** yes. A throwaway test outside the repository
  (`/tmp/claude-10010-repro/slow-private-tmpdir-cleanup.test.ts`, since deleted) wrote
  100,000 small files into the private `TMPDIR` the preload gives it. Its run
  under contention through the real `apps/web` preloads,
  `REPRO_FILES=100000 bun scripts/test-under-contention.ts -- bun test --cwd apps/web /tmp/claude-10010-repro/slow-private-tmpdir-cleanup.test.ts`,
  printed `(fail) (unnamed) [20848.97ms] ^ a beforeEach/afterEach hook timed
  out for this test`, with its one test passing. This is the recorded shape.
  The recorded 5,001.84 ms is close to the timer rather than an arbitrary
  synchronous duration, so which of the three hooks stalled on 2026-11-23 is
  not known. Each does only a few small removals for this file, so the stall
  was host I/O, as the same window's 5 s SQLite commit suggests.
- **Owner under contention:**
  `mise run test:logged -- --name flaky-10010-contention -- bun scripts/test-under-contention.ts -- bun test --cwd apps/web src/lib/build-pipeline-agent.test.ts --rerun-each=20`
  passed (7.5 s).
- **Needed:** a decision on the fix. Importing `./default-test-timeout` first
  in `tests/setup.ts` would give these cleanup hooks the 60 s floor that
  `default-test-timeout.ts` sets to replace Bun's 5 s default "per test and
  hook". That would change a budget. The alternative is to take synchronous I/O out of the
  budgeted hooks. A test that pins the import order (hooks registered
  after `setDefaultTimeout`) should go with either.

## Resolution (2026-12-08)

- **Root cause:** the `apps/web` preload (`tests/setup.ts`) imported the
  three isolation modules before `./default-test-timeout`. Bun fixes a hook's
  budget when the hook is registered, so their synchronous cleanup `afterAll`
  hooks kept Bun's 5 s default instead of the 60 s floor that
  `default-test-timeout.ts` exists to give every test and hook. A host I/O
  stall during that cleanup (the same window logged a 5 s SQLite commit)
  then failed the file as an `(unnamed)` hook timeout. `tests/setup-node.ts`,
  the backend and bridge preload, had the same order.
- **Fix:** both preloads import `./default-test-timeout` first, so the
  cleanup hooks are registered under the floor. A new guard,
  `tests/unit/preload-hook-budget.test.ts`, fails if either preload imports
  an isolation module before it. This gives the hooks the budget the suite
  already intended for them; it does not make the cleanup faster, so it is a
  raised budget and weaker evidence than a removed race — a cleanup that
  stalls for over a minute would still fail, by design of the floor.
- **Reproduced:** yes — a throwaway test (`apps/web/src/zz-flaky-10010/fill.test.ts`,
  deleted afterwards) wrote 300,000 files into the private `TMPDIR` the
  preload gives it. With the old order,
  `bun scripts/test-under-contention.ts --burners 12 -- bun test --cwd apps/web src/zz-flaky-10010/fill.test.ts`
  printed `(fail) (unnamed) [15944.47ms]` / `a beforeEach/afterEach hook timed
  out for this test` with its own test passing (1 pass, 1 fail, 74.3 s). With
  the import moved first, the same command passed (1 pass, 0 fail, 64.7 s).
- **Stress:** `mise run test:logged -- --name flaky-10010-owner -- bun scripts/test-under-contention.ts -- bun test --cwd apps/web src/lib/build-pipeline-agent.test.ts --rerun-each=20`
  passed (exit 0, 2.3 s), and `mise run test:files -- tests/unit/preload-hook-budget.test.ts`
  passed 2 of 2.

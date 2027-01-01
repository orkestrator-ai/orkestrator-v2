# `direct backend command registry coverage > reports Docker maintenance state; unreviewed removal is refused`

- **ID:** 0633
- **Status:** resolved
- **Date observed:** 2026-10-20
- **Original command:** `mise run test` (as `mise run test:logged -- --name final-suite`)
- **Worker configuration:** workspace group (web, backend, desktop, web-public, cli, protocol, toolchain), backend package alongside six others
- **Failure:** `apps/backend/tests/commands-registry-coverage.test.ts:252` —
  `invoke("get_orkestrator_containers", {}, context)` rejected where the test
  expects it to resolve, 350.1 ms. The preceding
  `get_docker_system_stats` assertion passed. The backend package ran 9,630
  tests across 537 files in 408.1 s. Docker was running on the host at the
  time of the isolated rerun.
- **Isolated rerun:** `mise run test:logged -- --name own-registry -- bun test
  --cwd apps/backend --preload ../../tests/setup-node.ts
  tests/commands-registry-coverage.test.ts` passed (0.9 s).
- **Recurrence:** failed again (280.3 ms) in the immediately following
  `mise run test` on the same tree, as the only failure of that run; the
  unchanged owning file passed alone again. Observed a third time on
  2026-10-21 (278.1 ms), again as the only failure of a full `mise run test`
  (429.2 s; root, bridges and codex-protocol groups all passed), with the
  owning file passing alone in 1.0 s. Three aggregate runs out of five on this
  host, so it reproduces readily under group load.
- **Hypothesis:** the container listing reaches the real Docker daemon, and the
  same aggregate run logs `container cases skipped: Docker or image
  orkestrator-artifact-preview-worker:1 unavailable` from
  `preview-modules.test`. Concurrent Docker work in the same group appears able
  to make the daemon briefly unavailable to this command, which then rejects
  rather than returning an empty list. Whether the right answer is a stubbed
  daemon for this coverage test or a tolerated rejection is undecided.
- **Notes:** unrelated to the branch it was observed on (the settings Usage
  tab); that change touches no Docker or container code path.
- **Related:** [0508](0508-registry-shared-data-newer-schema.md) records the
  same test name with a different cause (a fixed temporary data directory
  holding a newer schema, which fails the owner unchanged). This case is the
  load-dependent one: the owner passes alone every time.

## Triage 2026-11-15

- **Disposition:** open.
- **Evidence:** the failure is a fast rejection (~300 ms), not a budget timeout, so the 60 s default in `tests/default-test-timeout.ts` does not address it. `get_orkestrator_containers` reads `docker ps` through the file's fake `docker` on `PATH` (20 s command deadline) and rejects only if that command fails; the rejection message was never recorded. The owner has changed in 10 commits since the last observation (2026-10-21), including `f5e5c9a12` (per-runtime module state) and `cd5770409` (temp-dir leaks), and no recurrence has been recorded since; that is not evidence of a fix.
- **Next step:** on recurrence, record the rejection message and whether the fake `docker` was the binary that ran.

## Resolution (2026-12-08)

- **Root cause:** shared fixture state across concurrent runs, not Docker.
  When this case was observed (2026-10-20 and 2026-10-21) the owner kept its
  data directory at the fixed path `path.join(os.tmpdir(), "ork-command-registry-data")`,
  so every worktree running the suite on the host opened the same SQLite
  database. `get_orkestrator_containers` reads the environment cleanup
  ledger from that directory (`loadProtection` in
  `apps/backend/src/core/containers/cleanup-inventory.ts`) and refuses at once
  ("Cleanup refused: the environment deletion ledger could not be read") when
  it cannot, while `get_docker_system_stats` never opens it. That is the
  recorded shape: the stats assertion passed and the container listing
  rejected in about 300 ms. Case [0508](0508-registry-shared-data-newer-schema.md)
  proved the same directory held a newer schema on 2026-10-20; another
  worktree writing or migrating it during an aggregate run explains why the
  failure came and went with host load. The rejection message itself was
  never recorded, so the attribution rests on that matching shape.
- **Fix:** already on `main` as `cd5770409` (#1339, 2026-10-27), which gives
  the owner a private `fs.mkdtemp(path.join(os.tmpdir(), "ork-command-registry-data-"))`
  per run, removed in `afterAll`. No recurrence since 2026-10-21, and none in
  the failed CI runs checked for this sweep.

## Verification (2026-12-08)

- **Reproduced:** yes. A copy of the current owner that wrote a database with
  `PRAGMA user_version = 999` into its data directory before the tests failed
  `reports Docker maintenance state; unreviewed removal is refused` in
  40.93 ms at the `get_orkestrator_containers` assertion, after the stats
  assertion passed, with `migration.failed … StorageDatabaseVersionError`
  logged from `cleanupDatabase`. The unchanged owner, whose directory no other
  process can reach, passes.
- **Stress:** `mise run test:logged -- --name registry-coverage-0633-stress -- bun scripts/test-under-contention.ts --core 11 --burners 6 -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./tests/commands-registry-coverage.test.ts --rerun-each=10`
  passed (exit 0, 21.1 s) on Linux host C (x64, 12 cores), base `922113751`.

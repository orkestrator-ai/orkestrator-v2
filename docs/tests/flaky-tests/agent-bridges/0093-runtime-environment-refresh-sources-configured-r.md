# `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment` (`bridges/codex-bridge/src/runtime-env.test.ts:179`)

- **ID:** 0093
- **Status:** resolved
- **Date observed:** 2026-08-11
- **Original command:** `bun test bridges --parallel`
- **Worker configuration:** Bun's parallel bridge-suite worker pool
- **Failure:** The test exceeded Bun's 5,000 ms timeout.
- **Suite counts:** 2,280 total, 2,268 passed, 11 skipped, 1 failed across 65 files with 7,400 assertions.
- **Isolated rerun:** `bun test ./bridges/codex-bridge/src/runtime-env.test.ts` -> 10 passed, 0 failed with 30 assertions in 102 ms; the affected test passed in 6.06 ms.
- **Hypothesis:** The helper-spawn test is sensitive to aggregate bridge-suite scheduling or process-start latency. It completed far below the timeout in isolation, but this single observation does not identify a narrower production or test defect.

## Recurrence on 2026-10-18 (reopened)

`mise run test:logged -- --name full-suite -- mise run test` on branch
`qualify-annotation-live-implement-0330a0bacc01` (`50c26708`, which does not
touch the Codex bridge) timed out in this case at 15,052.48 ms against its
15,000 ms timeout, in the bridges group (408.8 s) on a heavily loaded macOS
host. Evidence: `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.Zq7Cut/bridges.log.gz`. The unchanged owning file passed
alone (9 passed, 98 ms; and
`mise run test:logged -- --name iso-codex-runtime-env -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --parallel=1 --only-failures`).
Reopened: the earlier resolution recorded no cause, and the larger timeout
did not hold.

## Recurrence — 2026-10-18

- **Command:** `mise run test:logged -- --name usage-all-tests -- mise run test`
- **Worker configuration:** Aggregate bridge group: two package tasks, one Bun worker per package, alongside workspace and root groups.
- **Failure:** The same helper-spawn case timed out at its current 15,000 ms deadline (15,000.41 ms). No bridge implementation changed in this usage-cache fix.
- **Evidence:** `orkestrator-test-run.BopZMS/bridges.log.gz` (Codex bridge runtime environment case).
- **Isolated rerun:** `mise run test:logged -- --name codex-runtime-env-rerun -- bun test ./bridges/codex-bridge/src/runtime-env.test.ts --preload ./tests/setup-node.ts --parallel=1 --only-failures` passed unchanged in 0.3 s.
- **Disposition:** Reopened. No timeout or assertion was relaxed; aggregate process-start latency remains the working hypothesis.

## Main merge validation — 2026-10-18

- **Command:** `mise run test:logged -- --name merge-full-suite -- mise run test`, aggregate reservations 4/1/2/1; one worker for the owning package/group.
- **Observation:** 15,023.64 ms timeout; owning file passed unchanged in 0.1 s.
- **Owning-file rerun:** `mise run test:logged -- --name merge-rerun-runtime-env -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --parallel=1 --only-failures` (exit 0).
- **Evidence:** `orkestrator-test-run.LitzDV/bridges.log.gz`; root group had 3051 passed, 1 skipped and 4 failed, including the separate README installer-link regression; Codex group had 2227 passed and 4 failed.
- **Assessment:** Confirmed recurrence; no implementation, assertion, skip or timeout changed.

## Agent-mail main merge recurrence — 2026-10-19

The aggregate failed this owner and its unchanged owning file passed with one worker. Exact commands, symptoms, counts, timings and bounded evidence are recorded in [0500](../aggregate-validation-runs/0500-agent-mail-main-merge-validation.md). No implementation, assertion, timeout or skip changed.

## Container credential qualification main merge — 2026-10-21

- **Command:** `mise run test:logged -- --name merge-suite -- mise run test`, merging `origin/main` (`d4171748`) into `5eb444af`. Workspace/root/bridge/protocol reserved 4/1/2/1 slots; the Codex bridge used one Bun worker. Browser, Electron and Docker validation also ran on the host.
- **Failure:** the configured runtime-helper case exceeded 15,000 ms (15,045.89 ms); Codex reported 2,242 passed, 34 skipped and one failed across 2,277 tests in 84 files (74.02 seconds); the bridges group exited 1 after 173.6 seconds.
- **Owning-file rerun:** `mise run test:logged -- --name merge-runtime-env-owner -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/runtime-env.test.ts --parallel=1 --only-failures` passed the entire unchanged file, exit 0, in 0.1 seconds.
- **Evidence:** `orkestrator-test-run.0xWTT4/bridges.log.gz` below the host temporary directory; outer run `orkestrator-test-run.s48Tpm`.
- **Assessment:** confirmed recurrence; process-start contention remains a hypothesis. No implementation, assertion, timeout or skip changed.

## Native-agent collaborator follow-up main merge — 2026-10-23

- Merge parents: `2bee5ac0b5fd732c13a23fdc1342b0f74b7b2a83` and `9da8131c8dd35328fadfa654379533c3cbcd6767`.
- Command: `ORKESTRATOR_TEST_AREA_BASE=$(git merge-base HEAD MERGE_HEAD) mise run test:logged -- --name merge2-tests -- mise run test`; workspace/root/bridges/protocol reservations 4/1/2/1, with one Bun worker per bridge package and two bridge packages concurrently.
- Exact failure: `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment`, `bridges/codex-bridge/src/runtime-env.test.ts`, timed out at 15005.86 ms against the unchanged 15-second deadline.
- The Codex package reported 2260 passed, 38 skipped and one failed across 84 files (57.44 s). All other bridge packages passed. Workspace, root/support and protocol-lockfile groups passed; the complete aggregate exited 1 after 627.0 s.
- Complete unchanged owner: `mise run test:logged -- --name merge2-codex-runtime-env-owner -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` passed (exit 0, 0.1 s).
- Evidence: `orkestrator-test-run.Dm83Kv/bridges.log.gz`; wrapper: `orkestrator-test-run.jIdcYh/merge2-tests.log.gz`, below the host temporary directory.
- The isolated pass confirms recurrence of the registered flake. No runtime-environment implementation, deadline, assertion or skip changed. The original aggregate exit remains failed.


## GitHub HTML renderer regression validation — 2026-10-24

- **Command:** `mise run test:logged -- --name repository-tests -- mise run test`, at `d843899e5` with only renderer and regression-test changes. Workspace/root/bridges/protocol reservations were 4/1/2/1; bridge packages used one Bun worker each with two packages concurrently. Component/browser validation also ran on the host.
- **Failure:** `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment` timed out at 15000.72 ms against the unchanged 15-second deadline. The Codex package reported 2307 passed, 40 skipped and one failed across 2348 tests in 86 files (50.58 s); the bridge group failed after 186.3 s.
- **Unchanged owning-file rerun:** `mise run test:logged -- --name codex-runtime-env-isolated -- bun --cwd=bridges/codex-bridge test ./src/runtime-env.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` passed the complete nine-test owner, exit 0, in 0.3 s.
- **Evidence:** `orkestrator-test-run.LK8buD/bridges.log.gz` and outer `orkestrator-test-run.UvryQg/repository-tests.log.gz` below the host temporary directory.
- **Assessment:** recurrence of the registered flake; aggregate process-start contention remains a hypothesis. No bridge implementation, deadline, assertion or skip changed. The aggregate failure remains explicit.

## Runtime-state ownership main merge — 2026-10-24

- **Original command:** `mise run test:logged -- --name merge-suite-retry -- mise run test`, default four/one/two/one workspace/root/bridge/protocol admission plan; bridge packages use one isolated Bun worker each.
- **Failure:** `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment` exceeded 15,000 ms at 15013.33 ms. Codex bridge package counts: 2,307 passed, forty skipped and one failed across 2,348 tests in 86 files (66.68 s execution).
- **Complete unchanged owner:** `mise run test:logged -- --name merge-codex-runtime-env-owner -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --preload ../../tests/setup-node.ts --parallel=1 --only-failures` passed (0.1 s logged).
- **Evidence:** host temporary artifact `orkestrator-test-run.fljCCp/bridges.log` (compressed at aggregate finalization), wrapper `orkestrator-test-run.Aly6dQ/merge-suite-retry.log`.
- **Assessment:** confirms the known aggregate recurrence. No assertion, timeout or skip changed.

## Agent accounts and sign-in (todo 0003) — 2026-10-24, node mbp3

- Command: `mise run test:logged -- --name codex-bridge -- bun run --cwd bridges/codex-bridge test:bridge` (one Bun worker), on the todo-0003 branch before its main merge.
- Exact failure: `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment` timed out at 15000.90 ms; the Codex package reported 2360 passed and one failed across 87 files.
- The branch does not touch `runtime-env.ts` or its test. The unchanged owning file passed alone: `bun test src/runtime-env.test.ts --preload ../../tests/setup-node.ts` from `bridges/codex-bridge` (9 passed, 0 failed).
- Evidence: `orkestrator-test-run.tfXbQS/codex-bridge.log.gz` below the host temporary directory.
- Assessment: confirmed recurrence. No implementation, deadline, assertion or skip changed.

## Annotation limitations latest-main refresh — 2026-10-24

- **Parents:** feature `2e7edbc161b60cb188437783168f8bc8135f5953` and main `95c9cb46ae0a2b12fbc10ff73fa7c0614b254a0d`.
- **Original command:** `ORKESTRATOR_TEST_AREA_BASE=0014505caeed69395b3cc996dd541fcc6df12c23 mise run test:logged -- --name refresh-0043-suite -- mise run test`; default 4/1/2/1 workspace/root/bridge/protocol reservations, one Bun worker per bridge package.
- **Failure:** the configured runtime-helper case exceeded its 15-second deadline (15,003.11 ms). Codex reported 2,337 passed, 40 skipped and one failed across 87 files (54.70 s); the bridge group retained exit 1.
- **Complete unchanged owner:** `mise run test:logged -- --name refresh-0043-codex-owner -- bun test --cwd bridges/codex-bridge --preload ../../tests/setup-node.ts ./src/runtime-env.test.ts --parallel=1 --only-failures` passed (exit 0, 0.2 s).
- **Evidence:** `orkestrator-test-run.fqu9cJ/bridges.log.gz` below the host temporary directory after aggregate completion.
- **Assessment:** confirms recurrence; no implementation, assertion, deadline or skip changed. The original aggregate remains non-green.

## PR auto-merge branch — 2026-10-31

- **Original command:** `mise run test:logged -- --name full-suite -- mise run test`, default admission plan, one Bun worker per bridge package, on branch `auto-merge-toggle-811626194e15-r1`.
- **Failure:** `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment` timed out at 15000.33 ms. Codex reported 2,313 passed, 53 skipped and one failed across 2,367 tests in 103 files (78.41 s).
- **Complete unchanged owner:** `mise run test:logged -- --name codex-runtime-env -- bun --cwd=bridges/codex-bridge test ./src/runtime-env.test.ts --parallel=1` passed (0.3 s).
- **Evidence:** `orkestrator-test-run.FfRoe7/bridges.log.gz` below the host temporary directory.
- **Assessment:** confirms recurrence. The branch does not touch any bridge; no implementation, assertion, deadline or skip changed.

## Session history review fixes — 2026-10-31

- **Original command:** `mise run test:logged -- --name review-full-suite -- mise run test`;
  Codex bridge used one isolated Bun worker while the component browser suite ran.
- **Failure:** `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment`
  timed out at 15,002.01 ms. Codex reported 2,311 passed, 53 skipped and seven
  failed across 103 files. Six other failures belonged to the response-bound
  change and its oversized test fixture; those were repaired separately.
- **Unchanged owner:** `mise run test:logged -- --name review-runtime-env-owner -- sh -c 'cd bridges/codex-bridge && bun test ./src/runtime-env.test.ts --parallel=1 --only-failures'`
  passed, exit 0, in 0.6 seconds.
- **Evidence:** `orkestrator-test-run.oNZxqS/bridges.log` below the host temporary
  directory (compressed at aggregate finalization). This confirms the existing
  timing-sensitive recurrence; no runtime environment code or deadline changed.

## Live logging review repair validation — 2026-11-01

Original command: `mise run test:logged -- --name review-repair-default -- mise run test`
on the shared macOS host, workspace/root/bridges/protocol reservations 5/1/2/1,
with the web package using two workers and the bridge packages one worker each.
The run waited 925 seconds for another worktree's aggregate reservation while
browser and Electron checks were also active. No assertion, timeout, skip or
implementation in this owner changed.

The source-helper case timed out at 15,048.06 ms. Its first unchanged owner
rerun also timed out (15,012.73 ms, eight pass and one fail):
`mise run test:logged -- --name codex-runtime-env-owner -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --parallel=1 --only-failures`.
A second unchanged owner passed in 0.6 s with the same arguments and name
`codex-runtime-env-owner-rerun`. Detached origin/main `4626c4d7a` also passed its
owner in 0.6 s; that pass is not evidence that the timeout is main-specific.
This confirms intermittence; the cause remains unknown.

Evidence: aggregate `orkestrator-test-run.BSqVX9/bridges.log` (compressed at
aggregate finalization), first owner `orkestrator-test-run.8in1Rk/codex-runtime-env-owner.log.gz`,
below the host temporary directory.

### Final default-suite verification — 2026-11-02

`mise run test:logged -- --name review-repair-default-controlled -- mise run test`
passed all four groups (exit 0, 741.9 seconds including a 540.5-second capacity
wait) at code commit `1144ea780`. The logging shutdown clock fix is in that
commit; the other owners listed here were unchanged. This green aggregate
does not establish a root cause for the still-open intermittent cases.


## MCP provenance review — 2026-11-02

Preparation's `mise run test` timed out the source-helper case at 15,004.30 ms.
An unchanged two-worker owner on the provenance branch also timed out at
15,012.99 ms (eight pass, one fail; logged name `repair-runtime-owner`,
`orkestrator-test-run.172pGI/repair-runtime-owner.log.gz`). Independently installed
detached `origin/main` at `38d55ee14` passed twice (0.5 s and 0.8 s), then
reproduced the same 15,003.51 ms timeout (eight pass, one fail):

```sh
mise run test:logged -- --name main-runtime-env-final -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --parallel=2 --only-failures
```

Main failure evidence: host temporary directory
`orkestrator-test-run.KPu07l/main-runtime-env-final.log.gz`, also copied to
`output/visual-previews/review-validation-evidence/` in the provenance worktree.
The main reproduction establishes that this recorded failure is pre-existing;
its intermittent cause remains unknown. No runtime owner, assertion or deadline
was changed.

### Pipeline bell repair validation — 2026-11-02

`mise run test:logged -- --name repair-full -- mise run test` at `2617fd20d`
failed `runtime environment refresh > sources configured runtime helper and applies refreshed shell environment` (15008.29ms; timed out).
The bridge group reserved two workers; evidence is host temporary directory
`orkestrator-test-run.Db1a7X/bridges.log` (compressed on finalization).
Unchanged owning-file rerun passed: `mise run test:logged -- --name repair-runtime-env -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --parallel=1 --only-failures`.
No root cause or independence from the branch is claimed; this case remains open.

## R4 diagnostics repair validation — 2026-11-03

`mise run test:logged -- --name r4-fixed-default-suite -- mise run test`
failed the exact helper-refresh case after 15,003.74 ms. Codex used one file
worker and reported 2,335 passed, 63 skipped, one failed. The workspace group
also had one preview-pool assertion failure; root and protocol groups passed.
Evidence: `/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.91L4AS/bridges.log.gz`.

The unchanged complete owner passed alone on the repair branch (exit 0, 0.4 s):

```sh
mise run test:logged -- --name r4-codex-runtime-owner -- bun test ./bridges/codex-bridge/src/runtime-env.test.ts --parallel=1 --only-failures
```

A detached `origin/main` worktree at
`a1218b081d9fa328db99a4c83b4461d3f66336ec`, with independently installed frozen
dependencies, passed 100 repetitions (exit 0, 6.4 s):

```sh
mise run test:logged -- --name r4-main-codex-runtime-owner -- bun test ./bridges/codex-bridge/src/runtime-env.test.ts --parallel=1 --rerun-each=100 --only-failures
```

This confirms intermittent behavior, not target-branch reproduction of the
timeout or proof of an environmental cause. No implementation, assertion,
timeout or skip changed.

The final exact aggregate rerun after logger sink acknowledgement passed the
entire bridges group (74.1 s), including this owner. Root and protocol groups
also passed. Backend still had the independently reproduced preview failure
and a Git fsmonitor timeout; no full-suite success is claimed. Evidence:
`/var/folders/w0/qhqx9hyx0kz0625nb35b7vv40000gq/T/orkestrator-test-run.OdacnP/summary.json`.

## Recurrence 2026-11-03

On branch `fix-ci-failures-c4a3c6a8620e-r1` (base `051261eee`), the aggregate
`mise run test:logged -- --name full-suite -- mise run test` failed this exact
case after 15,014.45 ms with one Codex file worker (`1x PARALLEL`). The other
bridge suites passed. The branch changes no bridge code. Evidence:
`/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.2la6fW/bridges.log.gz`.

The owner passed alone twice (exit 0, 0.1 s each):

```sh
mise run test:logged -- --name codex-runtime-env -- mise exec -- bun --cwd=bridges/codex-bridge test --preload ../../tests/setup-node.ts src/runtime-env.test.ts
```

Still intermittent, only under aggregate load; no new cause identified.

## Observation, 2026-11-04

- **Command:** `mise run test` (default aggregate), tab focus branch; the bridges group ran alongside the other groups.
- **Failure:** timed out after 15000.02 ms in `bridges/codex-bridge/src/runtime-env.test.ts`. `codex-bridge` reported 2391 pass, 2 fail.
- **Owning-file rerun:** `mise run test:logged -- --name runtime-alone -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts --parallel=1 --only-failures` passed (0.2 s).
- **Hypothesis:** not established. The change under test touches no bridge code. No assertion, timeout or skip was changed.

## Background-wait message validation — 2026-11-05

`mise run test` on a branch with no `bridges/` changes failed the exact
helper-refresh case after 15,002.32 ms, with one file worker. The run shared the
host with a live `dev:test` profile and a Playwright browser, so the host was
busier than a normal aggregate run.

The unchanged owner passed alone (9 passed, 0 failed, 123 ms):

```sh
bun test src/runtime-env.test.ts --preload ../../tests/setup-node.ts --parallel=1
```

Run from `bridges/codex-bridge`. No root cause is claimed; this case remains open.

## Investigation — 2026-11-06 (not reproduced; still open)

40 fresh-process runs of this owner (with `fake-codex-app-server.test.ts`,
`--parallel=2`) passed on Linux, both idle and under three extra CPU-bound
loops at host load average 37 (`br-0093-loop`, `br-0093-loop-load`). The
timed-out test is the first in the file to spawn a child (`/bin/sh` through
`execFile`, which has no timeout). Earlier notes record that the owner
alone timed out at least twice (2026-11-01, 2026-11-02, both macOS), so a
previous file's state is not required. See the matching note in 0210: both
cases look like the first child spawn of a fresh test process whose exit is
never observed. Unconfirmed. Separately, `refreshRuntimeEnvironment` puts no
bound on that helper. A helper that never exits would stall every app-server
start that waits on the refresh. That is a product robustness gap worth a
bounded `execFile` timeout, but adding one would only turn this test's hang
into an assertion failure, so it was not made as a flake fix.

## Deadline change, still open (2026-11-15)

`bridges/codex-bridge/src/runtime-env.test.ts` no longer gives this case its own 15 s budget (`}, 15_000)` removed), so it gets the shared 60 s default from `tests/default-test-timeout.ts`. This does not address the 2026-11-06 hypothesis that the first child spawn of the test process never reports its exit: if that is the cause, 60 s only delays the same failure. Not reproduced here; the file passed (`bun test --cwd bridges/codex-bridge ... ./src/runtime-env.test.ts`, with `fake-codex-app-server.test.ts` and `app-server-http.test.ts`, `--parallel=2`, 2.4 s). Next recurrence: record whether the `/bin/sh` child was alive and whether `exit` fired without `close`. The unbounded `execFile` in `refreshRuntimeEnvironment` remains a separate product gap.

## Investigation (2026-11-19) — not reproduced on macOS; still open

0093, 0210 and 0219 share one shape: a test (or, for 0219, the old per-test
bridge stop) waits for a spawned child's `exit` or `close` and hits its full
budget. On macOS with Bun 1.4.4 at host load about 35, two probes tried to make
that exit go unobserved:

- 300 fresh Bun processes, eight at a time, each spawning
  `fake-codex-app-server.mjs --version` and waiting for `close` with an 8 s
  watchdog: no hang, every output intact.
- One Bun process running 2,000 children 24 at a time, alternating
  `spawn(fake --version)` (waiting for `close`) and `execFile("/bin/sh", ["-c",
  "echo hi"])` (the shape of 0093's helper), with a 15 s watchdog per child:
  2,000 done, no hang (4.9 s).

Neither reproduced a lost exit, so no code changed. The next recurrence should
still record whether the child was alive and whether `exit` fired without
`close`.

## EL01 sidebar review rerun — 2026-11-19

- **Base:** `5e9835d0a6981a8d2c217d8941e2e065abbe3008`. The recurrence check confirmed case 0093 was open on this base.
- **Aggregate:** `mise run test:logged -- --name review-default-tests -- mise run test`, with six workspace, one root, two bridge and one protocol-lockfile worker slots. The Codex test timed out at 60,000.01 ms. Codex reported 2,544 passed, 70 skipped and one failed across 127 files.
- **Focused rerun:** `mise run test:logged -- --name el01-codex-runtime -- bun --cwd=bridges/codex-bridge test src/runtime-env.test.ts --parallel=2 --only-failures` passed in 0.2 s. The bridge group’s log is in the host’s `orkestrator-test-run.4kGq9J` directory. No bridge source or test changed.

## Sweep (2026-12-08): not reproduced; still open, now self-reporting

- **No recurrence on CI since 2026-11-19:** the logs of all 31 failed
  `Tests (root-bridges)` jobs of the "CI" workflow since 2026-11-25 (179 more
  passed) list no failure of this owner (`gh run view <run> --log-failed
  --job <job>`, every `(fail)` line). The recorded observations were mostly
  local `mise run test` aggregates, which this sweep cannot see.
- **Not reproduced on Linux:** `mise run test:logged -- --name
  stress-0093-0210-0219 -- bun scripts/test-under-contention.ts --
  <loop>` (six CPU burners pinned with the command to one core, base
  `922113751`). The loop made 30 fresh-process runs of `bun test
  ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts
  --preload ../../tests/setup-node.ts --parallel=2` (from
  `bridges/codex-bridge`) and 30 of `bun test ./src/acp-generalization.test.ts
  --preload ../../tests/setup-node.ts --parallel=1` (from
  `bridges/acp-bridge`). PASS, 60 of 60, 113.0 s.
- **Change: the test now reports the hang itself.** Every note since
  2026-11-06 asks the next recurrence to say whether the child was still
  alive and whether `exit` fired without `close`; a bare timeout says
  neither. `bridges/codex-bridge/src/testing/child-hang-watchdog.ts` records
  the child's spawn, `exit`, `close`, output and stream ends as they happen.
  At 45 s, below the 60 s test floor, it fails the test with that record
  (for example `alive=yes exit=never close=never stdout=0B open`).
  It wraps the production executor in
  `sources configured runtime helper and applies refreshed shell
  environment` (passed to `refreshRuntimeEnvironment` as `run`), and says
  "no shell was spawned" when the stall is before the spawn (the helper's
  input reads).
  The watchdog only replaces the bare timeout with that report. It is not a
  shorter deadline: these children take milliseconds. No assertion changed.
- **Needed to close:** one recurrence with that report. A `close` that never
  arrives after `exit` points at stream handling in Bun's child process; a
  child that is alive with no output points at its start; neither seen
  points at the parent's event loop.

## Investigation (2026-12-16)

On `fc552f5ce`, macOS arm64 with Bun 1.4.4 and host reachability off,
the three Codex owners passed 100 repetitions in one invocation and
100 fresh invocations under six unpinned CPU burners. Another 25 fresh
invocations at background priority ran beside two account-switch suites.
All 225 runs passed (2,925/2,925 tests across the three files).

```sh
mise run test:logged -- --name codex-before --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures --rerun-each=100
mise run test:logged -- --name codex-fresh --show-output -- bun scripts/test-under-contention.ts --burners 6 -- bash -ec 'for i in {1..100}; do bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures; done'
mise run test:logged -- --name cold-child --show-output -- taskpolicy -b bash -ec 'for i in {1..25}; do bun test --cwd bridges/codex-bridge ./src/runtime-env.test.ts ./src/testing/fake-codex-app-server.test.ts ./src/testing/child-hang-watchdog.test.ts --preload ../../tests/setup-node.ts --parallel=3 --only-failures; done'
```

The actual helper refresh passed 225/225 times. No watchdog report
distinguished an input read from a stalled shell or an undelivered close.
Keep open until a failing aggregate captures the runtime-env shell's spawn,
exit and stream report. Replacing the production executor with a stub
would remove the behavior this test exercises.

## Resolution (2026-12-30)

- **Root cause:** Bun 1.4.4 lost child-process events. When an event-loop tick
  ran inside another (an awaited `expect(promise).resolves` or `.rejects` did
  this in `bun test`), the outer tick skipped the rest of its ready events. A
  child's output pipes, and on macOS its exit, are watched one-shot, so a
  skipped event never came again and `close` never fired
  ([upstream notes](../../../upstream-issues/bun-nested-tick-loses-child-process-events.md)).
  The production executor waits for that `close`, so the refresh never settled.
- **Fix:** Bun 1.5.0, the project's pin since `42d2db26c` (2026-12-19), no
  longer runs that nested tick. The code of this test did not change now. Its
  hang report stays, so a new loss would name itself.
- **Reproduced:** yes, by injection. A scratch test spawned two children at a
  time exactly as this test does (`execFile("/bin/sh", ["-c", …])`), then awaited
  `expect(Bun.sleep(1)).resolves` while they finished. Bun 1.4.4 hung 3 of 60 rounds, with `exit` seen and `close=never`; without the nested tick, 0 of 60. Bun 1.5.0 hung 0 of 1,060.
  The committed probe (`scripts/lost-child-event/nested-tick.ts`, 500
  iterations) agrees: 1.4.4 lost 82 of 1,000 closes in `sleep` mode and 75 of
  1,500 in `resolves`; 1.5.0 lost none. All of this ran on Linux arm64.
- **Not established:** which work ran the nested tick in the recorded aggregate
  runs, and nothing was run on macOS, where they happened.
- **No recurrence since the upgrade:** the last recorded failure predates it,
  and none of the 45 failed `root-bridges` CI jobs from 2026-12-19 to
  2026-12-30 lists this test.
- **Stress:** `mise run test:logged -- --name s-child -- bun
  scripts/test-under-contention.ts --core 14 --burners 6 -- <loop>` over
  `runtime-env.test.ts`, `fake-codex-app-server.test.ts` and
  `child-hang-watchdog.test.ts` in fresh processes: 30 of 30, 24.0 s, Bun
  1.5.0, base `575588b6d`.

## Bound on the production read (2026-12-30)

The product gap noted on 2026-11-06 and 2026-11-15 is closed:
`refreshRuntimeEnvironment` now runs its shell through `runCommand`
(`bridges/codex-bridge/src/runtime-env-shell.ts`), which stops it after 5 s and
does not wait for a pipe's `close`. This test still watches an `execFile` of the
same shell, because its hang report needs the child's own events.

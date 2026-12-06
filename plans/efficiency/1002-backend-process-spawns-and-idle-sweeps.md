---
id: 1002
title: "Backend process spawns and idle loops"
phase: 1
plan: "S-6, S-9, S-14, S-15, L-6, L-9, G-5"
status: done
depends_on: []
blocked_by: ""
owner: claude-worker
branch: backend-process-sweeps-96eab57b4aa1-r1
pr: ""
updated: 2026-12-06
---

# 1002 · Backend process spawns and idle loops

- **Report:** [S. Storage, change tracking and git](../../docs/reports/2026-12-05-efficiency.md#s-storage-change-tracking-and-git) (S-6, S-9, S-14, S-15), [L. Background loops](../../docs/reports/2026-12-05-efficiency.md#l-background-loops-and-external-processes) (L-6, L-9), [G. Gateway and transport](../../docs/reports/2026-12-05-efficiency.md#g-gateway-and-transport) (G-5)
- **Depends on:** none
- **Blocks:** [2001](2001-row-level-store-writes.md) (shares `commands/pr-monitor.ts`)
- **Parallel with:** 1001, 1003, 1004, 1005, 2002, 2006, 2009, 3001
- **Size:** S
- **Area:** backend (`apps/backend/src/core`)

## Goal

Recurring backend work stops spawning a process, or walking a tree, for an
answer it already has. Every finding here is a small local change; none was
re-checked after the reviewer, so each starts with a re-read.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| S-6 | Every local diff scan spawns 2–3 extra git processes for a baseline check whose inputs rarely change. | `apps/backend/src/core/diff-stats-tracking.ts:273-276`, `:543-587`; `diff-baseline.ts:62-92` | traced | Medium |
| S-9 | Content-only edits are classified as tree changes and re-walk the file tree, with no minimum gap, while the Files panel was read in the last minute. | `worktrees/watcher.ts:229-230`, `:635-644`; `diff-stats-service.ts:1141`; `worktrees/tree-snapshots.ts:274-279` | traced | Low–Medium |
| S-14 | Each PR-monitor sync spawns two git processes per project-home environment, with no concurrency bound. | `git/pr-monitor-runtime.ts:199-212`; `commands/pr-monitor.ts:616-621` | traced | Low |
| S-15 | Editor file reads and writes decode every environment and run a synchronous `realpath` per environment. | `commands/registry-terminal.ts:267-277`; `packages/protocol/src/node/worktree-paths.ts:5-15` | traced | Low |
| L-6 | Retired looped-review cleanup retries stuck entries every 60 s forever, with a bridge start each time; a deleted environment's entry is never removed. | `core/index.ts:3124-3131`, `:2758-2778`; `storage/retired-features.ts:194-234`; `review/retired-looped-review-cleanup.ts:11-33` | traced | Low |
| L-9 | The login file watcher runs OpenCode login renewal and two store loads every 60 s with no running container. | `containers/login-file-watcher.ts:161-187`, `:86-95` | traced | Low |
| G-5 (small part) | Every new preview upstream connection spawns `lsof`; a Linux host without it spawns a failing `lsof` and then `ss` each time. | `previews/service-registry.ts:1316-1369`; `previews/listener-ownership.ts:178-187`, `:247-277` | traced | Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **S-6.** Memoise the baseline check on `(HEAD oid, target-ref oid, createdFromCommit)`, one entry per worktree.
- [x] **S-9.** Set the watcher's `tree` flag only for a rename or a null filename, so a content-only edit does not invalidate the tree snapshot.
- [x] **S-14.** Bound the per-environment git spawns of a sync and reuse a result within one sync pass.
- [x] **S-15.** Compare resolved path strings first; canonicalise with an asynchronous `realpath` only on a miss.
- [x] **L-6.** Give each stuck entry a backoff, throttle its log line, and drop an entry whose environment no longer exists.
- [x] **L-9.** Skip the pass when no running container consumes the login files.
- [x] **G-5.** Remember that `lsof` is absent on this host and go straight to `ss`. Keep the ownership check itself.

## Tests

- [x] Two diff scans with unchanged oids run the baseline git commands once; a moved HEAD or target ref runs them again.
- [x] A content-only watcher event leaves the tree snapshot valid; a rename invalidates it.
- [x] A sync over N project-home environments never has more than the bound in flight.
- [x] An editor read of a path inside the worktree makes no `realpath` call when the strings already match; a symlinked path still resolves correctly.
- [x] A stuck cleanup entry is retried at growing intervals and is removed when its environment is gone.
- [x] The login watcher's pass does no store load with no running container.
- [x] After one failed `lsof` spawn (`ENOENT`), later ownership checks do not spawn it.

## Invariants to keep

- The preview listener-ownership check is a documented security step: it must still run for every new upstream connection, only without the known-missing tool.
- A watcher change that does alter the tree (create, delete, rename) must still invalidate the snapshot; missed events stay detectable.
- Path confinement for editor reads and writes: the string fast path must not accept a path the `realpath` check would refuse (symlinks out of the worktree).
- Signal only processes this code spawned.

## Decisions

1. **S-15, fast path safety.**
   - String compare first, `realpath` on a miss only (recommended): removes the synchronous call on the common path. Con: must be shown that a path whose strings match cannot differ after resolution; if it can (a symlinked component), keep the resolution and make it asynchronous instead.
   - Asynchronous `realpath` always: safe by construction. Con: still one system call chain per environment.
2. **G-5, how long "absent" is remembered.**
   - For the life of the process (recommended): simplest; a tool installed later is picked up on restart.
   - With a retry after some minutes: picks up a late install. Con: more state for a rare case.

## Done when

- [x] Each box above is ticked or struck with a dated reason.
- [x] `apps/backend/scripts/recurring-baseline.ts` shows no increase in git spawns per idle minute against the figures in the report.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning
tests through `mise run test:files`. Review preparation runs `mise run test`.
Previews are touched only in the ownership helper; add
`mise run test:preview:browser` if the change reaches forwarding code.

## Notes

- The pooled-upstream part of G-5 (mux tunnel streams bypass the upstream pool) is Medium and is not in this item. Add it here as a box only if it turns out small; otherwise give it a new Phase 2 ID.
  2026-12-06: not taken up here, and not small. It still needs its own
  Phase 2 ID; this run did not add one, because parallel items may each edit
  only their own row of the index.
- **Drift (2026-12-06, against `main` at `cd59fada5`).** Every cited site was
  re-opened and every finding held as described. Line numbers matched to
  within a line: `index.ts:3124-3131` starts one line earlier (the job's
  opening brace at 3123), and `diff-stats-tracking.ts:273-276` is the scan
  hook that calls `checkBaseline`. No finding was wrong or already fixed, so
  no box is struck.
- **S-6.** The memo still needs the commits it is keyed on, so a check now
  costs one `git show-ref --head` (HEAD and both candidate target refs in one
  process) instead of `for-each-ref` plus one or two `merge-base`s; the
  merge bases run only when HEAD, the target ref or the creation commit moved.
  `merge-base` now takes the oids `show-ref` read, so the answer always
  matches the key it is stored under. An undefined (unavailable) answer is
  never remembered, and the stored-baseline comparison still runs every time.
  The memo is one fixed-size entry per live worktree, pruned by every sync
  (`baselineMemos` cache gauge).
- **S-9.** Every platform's watcher reports a name appearing or going as
  `rename` (checked on Linux with Bun 1.4.4: create gives `rename` then
  `change`, a write gives `change` only, rename/mkdir/delete/rmdir give
  `rename`). macOS FSEvents through libuv/Bun reports `rename` whenever a
  created, removed or renamed flag is set, so a coalesced create-and-write
  still dirties the tree; the existing exclusion-proof code already relied on
  `rename` meaning a structural change on both platforms. The tree lists
  names and kinds only, so a content edit cannot change it. Not checked live
  on a Mac in this run.
- **S-14.** One sync now shares a per-pass `createProjectHomeCheckoutReads`:
  each project's root and each root's branch is read once, at most
  `PROJECT_HOME_READ_CONCURRENCY` (4) `git` processes at a time. A new
  instance per pass, so a branch switched between passes is still seen.
- **S-15.** Decision 1 took the recommended option. Equal resolved strings
  canonicalise to the same path (one function of one input), so the string
  match accepts nothing the `realpath` comparison would refuse; a symlinked
  spelling misses the fast path and is canonicalised (asynchronously, through
  the new `canonicalWorktreePathAsync`), and a symlink out of every worktree is
  still refused. The write path's own "worktree moved" check also became
  asynchronous. The command still loads the environment list (the decode half
  of the finding); that read is shared by every command and outside this box.
- **L-6.** Each queued identity gets its own backoff (`RetiredReviewBackoff`:
  1 min, doubling to 1 h) and its pending log line is written on the 1st, 2nd,
  4th, 8th… failure. An identity whose environment record is gone is dropped:
  deletion stops the environment's bridges and removes its container before
  `removeEnvironment` (`environments/delete.ts`), so nothing is left to abort.
  A storage failure still rejects and keeps the identity. The schedule is
  process memory, so a backend start still tries every entry once.
- **L-9.** The pass reads the shared, read-only environments snapshot first
  (no decode while the store is unchanged) and stops when no running
  container is found: no config load, no OpenCode renewal request, no
  fingerprints. Accepted trade-off: while nothing runs, OpenCode's hand-off
  file is no longer renewed from a running host 2.x server, so a container
  that starts after a long idle spell gets the file as it stands from its own
  start and the renewed copy at the watcher's next pass (within a minute).
- **G-5.** Decision 2 took the recommended option: absence is remembered for
  the life of the process. The listener-ownership walk still runs for every
  new upstream connection; only the known-missing `lsof` spawn is skipped. An
  `lsof` that failed for any other reason is tried again next time.
- **Measurement.** `mise exec -- bun apps/backend/scripts/recurring-baseline.ts`
  on this branch (Linux x64, Bun 1.4.4) gives exactly the report's idle
  figures: `git-spawn` 2.1 per minute for one local environment and 20.7 for
  ten local environments with PRs (`gh-spawn` 12.6), and every other scenario
  unchanged. No increase. The harness drives `DiffStatsService` directly and
  models neither the baseline check (S-6) nor the PR-monitor sync's project
  homes (S-14), so it cannot show their decrease; the counters in the tests
  above do (S-6: two `merge-base`s once for unchanged oids, again after each
  move; S-14: ten homes over five projects read 5 roots and 5 branches, not
  20, with at most 4 in flight).
- **Branch name.** The pipeline created the branch without the item ID; the
  pull request title carries it (`perf(backend): 1002 process spawns and idle
  sweeps`).

## Work log

- 2026-12-06: all seven findings fixed with their named tests (see Notes for
  each change and the measurement).

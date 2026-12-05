---
id: 1002
title: "Backend process spawns and idle loops"
phase: 1
plan: "S-6, S-9, S-14, S-15, L-6, L-9, G-5"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **S-6.** Memoise the baseline check on `(HEAD oid, target-ref oid, createdFromCommit)`, one entry per worktree.
- [ ] **S-9.** Set the watcher's `tree` flag only for a rename or a null filename, so a content-only edit does not invalidate the tree snapshot.
- [ ] **S-14.** Bound the per-environment git spawns of a sync and reuse a result within one sync pass.
- [ ] **S-15.** Compare resolved path strings first; canonicalise with an asynchronous `realpath` only on a miss.
- [ ] **L-6.** Give each stuck entry a backoff, throttle its log line, and drop an entry whose environment no longer exists.
- [ ] **L-9.** Skip the pass when no running container consumes the login files.
- [ ] **G-5.** Remember that `lsof` is absent on this host and go straight to `ss`. Keep the ownership check itself.

## Tests

- [ ] Two diff scans with unchanged oids run the baseline git commands once; a moved HEAD or target ref runs them again.
- [ ] A content-only watcher event leaves the tree snapshot valid; a rename invalidates it.
- [ ] A sync over N project-home environments never has more than the bound in flight.
- [ ] An editor read of a path inside the worktree makes no `realpath` call when the strings already match; a symlinked path still resolves correctly.
- [ ] A stuck cleanup entry is retried at growing intervals and is removed when its environment is gone.
- [ ] The login watcher's pass does no store load with no running container.
- [ ] After one failed `lsof` spawn (`ENOENT`), later ownership checks do not spawn it.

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

- [ ] Each box above is ticked or struck with a dated reason.
- [ ] `apps/backend/scripts/recurring-baseline.ts` shows no increase in git spawns per idle minute against the figures in the report.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning
tests through `mise run test:files`. Review preparation runs `mise run test`.
Previews are touched only in the ownership helper; add
`mise run test:preview:browser` if the change reaches forwarding code.

## Notes

- The pooled-upstream part of G-5 (mux tunnel streams bypass the upstream pool) is Medium and is not in this item. Add it here as a box only if it turns out small; otherwise give it a new Phase 2 ID.

## Work log

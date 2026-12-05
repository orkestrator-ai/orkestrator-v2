---
id: 3003
title: "Idle tmux tabs, container PR reads and change-tracking scans"
phase: 3
plan: "L-2, L-5, L-7, S-5, S-7, S-8"
status: not-started
depends_on: [1001]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 3003 · Idle tmux tabs, container PR reads and change-tracking scans

- **Report:** [L. Background loops](../../docs/reports/2026-12-05-efficiency.md#l-background-loops-and-external-processes) (L-2, L-5, L-7), [S. Storage, change tracking and git](../../docs/reports/2026-12-05-efficiency.md#s-storage-change-tracking-and-git) (S-5, S-7, S-8)
- **Depends on:** [1001](1001-backend-event-loop-stalls.md), for shared files (`change-tracking/capture.ts`, `change-tracking/service.ts`)
- **Blocks:** nothing
- **Parallel with:** 1002–1005, 2001–2009, 3001, 3002, 3004
- **Size:** M–L. The two halves (tmux and PRs; change tracking) share no files and may be split into two pull requests if one is ready long before the other; give the second a new ID.
- **Area:** backend `tmux/`, PR monitor, `change-tracking/`. Read [`docs/architecture/change-tracking.md`](../../docs/architecture/change-tracking.md) and [`docs/architecture/container-lifecycle.md`](../../docs/architecture/container-lifecycle.md) first.

## Goal

An idle container environment costs fewer Docker process spawns per minute,
and change-tracking work per tool call stops growing with the length of the
thread. Each change here alters a cadence or a scan shape, so each is
measured first.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| L-2 | An idle container tmux tab costs one `docker exec` every 2.5 s forever (24 a minute), viewed or not; the interval was chosen to stay under the 3 s liveness age mail presence accepts. | `apps/backend/src/core/tmux/session-manager.ts:694-752`, `:900-912`; `tmux/shared.ts:40-73`; `tmux/backend.ts:479-484` | traced | Medium |
| L-5 | An idle local tmux tab spawns `tmux has-session` and `tmux capture-pane` separately, about 50 spawns a minute, with no doorbell. | `tmux/backend.ts:451-468`; `tmux/session-manager.ts:694-697`, `:722-733`, `:908-911` | traced | Low–Medium |
| L-7 | Container PRs never use the batch reader: one login-shell `docker exec gh` per PR per poll, plus more for rollup and permissions. | `commands/pr-monitor.ts:417-420`, `:446-465`, `:528-532`, `:552-556`; `commands/container-exec.ts:15-28` | traced | Low–Medium |
| S-5 | Operation volume is recomputed over every operation of the thread segment on each evidence pull: up to 10,000 turns, one `turnops:` parse and one ledger read per operation, all synchronous. Cost per tool call grows with the segment, so a long thread pays quadratically. | `change-tracking/service.ts:994`, `:1028-1066`; `change-tracking/measurement-service.ts:766-802` | traced | Medium–High for long threads |
| S-7 | Each demanded Git scope reruns its own 3–6 process pipeline after every environment scan, unchanged scans included; each is its own `docker exec` in a container. | `change-tracking/service.ts:501`; `change-tracking/git-scopes.ts:269-281`, `:304-333`, `:438-456` | traced | Medium |
| S-8 | Container captures read and hash every file on every capture (up to every 5 s in a running turn); the host stat-stamp skip does not exist for containers. A documented limitation. | `change-tracking/capture.ts:556-560`, `:569`, `:691-700`; `change-tracking/policy-registry.ts:101`; `docs/architecture/change-tracking.md:1141-1142` | traced | Medium |

The recurring-work harness puts the production shape (both container signals
installed) at about 4.6 `docker exec` a minute per idle container. It does not
drive the per-tab tmux loop, so L-2 is on top of that figure.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline, tmux.** Extend `apps/backend/scripts/recurring-baseline.ts` to drive the tmux tab loop for idle local and container tabs, and record spawns per idle minute.
- [ ] **L-5.** Ask tmux for both answers in one invocation. This part is small and has no cadence change.
- [ ] **L-2.** Ring the doorbell from tmux `session-closed` and pane-activity hooks, stretch the signalled-idle read towards the 30 s safety interval the Claude state poll uses, and let mail presence accept the doorbell-confirmed state in place of a read under 3 s old. See Decisions.
- [ ] **L-7.** Use the host batch reader for a container PR when the host holds a token entitled to the repository; otherwise read all of a container's PRs in one exec. See Needs live evidence.
- [ ] **Baseline, change tracking.** Extend `scripts/efficiency/ledger-scale.ts` (or add a workload) to a thread of several hundred turns, and record the time and SQLite statements of one evidence pull at the start and the end of the thread. Add a counter of git processes per environment scan with three demanded scopes.
- [ ] **S-5.** Cache each finished turn's contribution to operation volume by its measurement id, with a count bound, and add the live turn's delta; or recompute the total only at turn end.
- [ ] **S-7.** Read HEAD and the filter inputs once per scan and share them across scopes; skip a tree-mode scope whose oids did not move.
- [ ] **S-8.** Pass each path's previous stat stamp to the in-container capture helper so it can skip unchanged files, as the host executor does. Gate it on an image capability so older images keep the full read.

## Tests

- [ ] The harness shows fewer spawns per idle minute for a signalled idle tab, and the same liveness answers.
- [ ] A tmux session that ends while its tab is idle is detected through the hook within the old 2.5 s bound; with the hook unavailable the loop falls back to the old cadence.
- [ ] Mail presence reports a doorbell-confirmed idle tab as present, and a tab whose container died as absent (the `docker events` follower already reports that).
- [ ] A container PR poll with several open PRs issues one read.
- [ ] One evidence pull late in a long thread costs the same order of work as one early in it; the published volume equals the full recomputation on a property test over random turn sequences.
- [ ] A scan with unchanged oids spawns no git process for tree-mode scopes.
- [ ] A container capture with unchanged files reads none of them, and a file whose content changed with the same size is still detected (the stamp includes mtime and the helper falls back to hashing when the stamp is unreliable).

## Invariants to keep

- Unmount is not cancel, and an inactive environment keeps its background work: a longer poll must not delay a pending prompt or approval reaching the user.
- Every missed event stays detectable. A doorbell is a hint; the safety read remains.
- A doorbell or hook that fails must fall back to the old cadence, never to no reads.
- Never report an environment idle while a turn may still be executing.
- Change-tracking measurements stay exact: a cached contribution is keyed on the measurement id, so a superseded measurement misses the cache.
- Every cache has byte and count bounds.
- Nothing in a container gains a capability; the capture helper runs as it does today.
- Never signal a process this code did not spawn; never kill tmux by name.

## Decisions

1. **L-2, how far the idle read stretches.**
   - To 30 s once a hook-driven doorbell is confirmed, with presence accepting the doorbell state (recommended): matches the Claude state poll's safety interval.
   - Keep 2.5 s and only merge the two tmux calls: no risk to presence. Con: the cost stays.
   - Stop the loop for tabs nobody is viewing: largest saving. Con: mail injection and queue drain depend on tab state while unviewed; this breaks "unmount is not cancel" unless every consumer is moved to the doorbell first.
2. **S-5, cache or recompute at turn end.**
   - Cache finished turns by measurement id (recommended): the live figure stays current during a turn.
   - Recompute only at turn end: simplest. Con: the volume shown during a long turn is stale.
3. **S-8, trust in container stat stamps.**
   - Stamp skip behind an image capability, with a periodic full hash (recommended): the same model as the host. Con: bind mounts and some filesystems report coarse mtimes; the helper must detect that and fall back.
   - Leave as documented: no risk.

## Done when

- [ ] Before and after spawn counts per idle minute, and before and after evidence-pull cost on a long thread, are in Notes.
- [ ] Each box is ticked or struck with a dated reason.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:agent:docker` for the
container parts. Review preparation runs `mise run test`. If the capture
helper in the image changes, `bash docker/tests/final-image-smoke.sh <image>`
and the "Container live qualification" run apply. Exercise the
inactive-environment path on a `dev:test` profile: an idle tab, a tab whose
session ends while unviewed, mail delivered to an idle tab.

## Needs live evidence or user approval

- L-7's host batch read for a container PR uses a GitHub token on the host. Proving it against a real repository uses the user's account; the agent-side proof is a stubbed reader.

## To-dos to update

- [0048](../../docs/todo/transcripts-and-observation/0048-recurring-work-qualification.md) task 12: container PR reads (L-7), and the harness's new tmux coverage.

## Notes

## Work log

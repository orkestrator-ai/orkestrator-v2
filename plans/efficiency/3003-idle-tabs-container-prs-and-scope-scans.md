---
id: 3003
title: "Idle tmux tabs, container PR reads and change-tracking scans"
phase: 3
plan: "L-2, L-5, L-7, S-5, S-7, S-8"
status: done
depends_on: [1001]
blocked_by: ""
owner: "build pipeline (efficiency 3003)"
branch: "scope-scans-a68324b6efa2-r1"
pr: "opened by this branch's pipeline"
updated: 2026-12-06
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline, tmux.** Extend `apps/backend/scripts/recurring-baseline.ts` to drive the tmux tab loop for idle local and container tabs, and record spawns per idle minute.
- [x] **L-5.** Ask tmux for both answers in one invocation. This part is small and has no cadence change.
- [x] **L-2.** Ring the doorbell from tmux `session-closed` ~~and pane-activity~~ hooks (pane-activity struck 2026-12-06, see Notes), stretch the signalled-idle read towards the 30 s safety interval the Claude state poll uses, and let mail presence accept the doorbell-confirmed state in place of a read under 3 s old. See Decisions.
- [x] **L-7.** Use the host batch reader for a container PR when the host holds a token entitled to the repository; otherwise read all of a container's PRs in one exec. See Needs live evidence.
- [x] **Baseline, change tracking.** Extend `scripts/efficiency/ledger-scale.ts` (or add a workload) to a thread of several hundred turns, and record the time and SQLite statements of one evidence pull at the start and the end of the thread. Add a counter of git processes per environment scan with three demanded scopes.
- [x] **S-5.** Cache each finished turn's contribution to operation volume by its measurement id, with a count bound, and add the live turn's delta; or recompute the total only at turn end.
- [x] **S-7.** Read HEAD and the filter inputs once per scan and share them across scopes. ~~Skip a tree-mode scope whose oids did not move.~~ (See Deviations.)
- [x] **S-8.** Pass each path's previous stat stamp to the in-container capture helper so it can skip unchanged files, as the host executor does. ~~Gate it on an image capability so older images keep the full read.~~ (Struck 2026-12-06: the helper is not in the image; it travels inline with every `docker exec`, so every image runs the same helper and there is nothing to gate. See Notes.)

## Tests

- [x] The harness shows fewer spawns per idle minute for a signalled idle tab, and the same liveness answers.
- [x] A tmux session that ends while its tab is idle is detected through the hook within the old 2.5 s bound; with the hook unavailable the loop falls back to the old cadence.
- [x] Mail presence reports a doorbell-confirmed idle tab as present, and a tab whose container died as absent (the `docker events` follower already reports that).
- [x] A container PR poll with several open PRs issues one batch read for status and check rollups. A cold permission or required-check cache can add a separate read.
- [x] One evidence pull late in a long thread costs the same order of work as one early in it; the published volume equals the full recomputation on a property test over random turn sequences.
- [x] Scopes share revision and filter reads. Tree comparisons observe current attributes, configuration and history even with unchanged tip OIDs.
- [x] A container capture skips content reads for settled regular files whose stamps match. Symlinks and a due full verification read content, and a same-size change is still detected when it moves the stamp.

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

- [x] Before and after spawn counts per idle minute, and before and after evidence-pull cost on a long thread, are in Notes.
- [x] Each box is ticked or struck with a dated reason.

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

### Drift (re-opened on `064bbf4bb`, 2026-12-06)

Every cited site was where the report put it or within a few lines; no
finding was wrong or already fixed. The tmux loop is
`TmuxSession.spawnPollLoop` at `session-manager.ts:683` (cited `:694`), its
liveness cadence at `:722-725` and the signalled-idle interval at `:907`;
`TMUX_SIGNALLED_IDLE_INTERVAL_MS` is at `shared.ts:72`. The local poll
snapshot is `backend.ts:446-468`. In `git-scopes.ts` `compute` starts at
`:351` (cited `:304-333`, which is now `runner` and `resolve`); the merge base
is at `:417` and the filter read at `:438`. In `capture.ts` the container
helper is `:487-569` and its `describe` `:691`. The rest matched.

### Measurements

**Idle tmux tabs** (`apps/backend/scripts/recurring-baseline-tmux.ts`, the
real `TmuxSession` loop on a manual clock, a 5-minute idle window after a
30 s warm-up, mail presence asking every 2 s with `livenessMaxAgeMs` 3 s).
Before is the base commit's tmux sources under the same harness.

| Tab | Spawns per idle minute, before | After | Presence answers (alive / asked), before and after | Presence probes |
| --- | --- | --- | --- | --- |
| Local | 49.8 | 39.8 | 150 / 150 | 0 |
| Container, no doorbell | 59.8 | 59.8 | 150 / 150 | 0 |
| Container, doorbell confirmed | 23.8 | 1.8 | 150 / 150 | 0 |
| Container, doorbell confirmed, tmux refuses the ring | 23.8 | 23.8 | 150 / 150 | 0 |

**Long-thread evidence pull** (`scripts/efficiency/long-thread-volume.ts`,
400 turns, one structured edit each; medians of the first and last five
pulls). Durations are wall time on a shared Linux host.

| Pull | Before | After |
| --- | --- | --- |
| Early (turns 1–5) | 2.82 ms, 124 statements | 2.41–2.77 ms, 103 statements |
| Late (turns 396–400) | 10.57 ms, 2,889 statements | 2.36–4.30 ms, 103 statements |

With the review fixes, the 400-turn run used a median of 107 statements
both early and late. It visited two segment membership rows and folded two
contributions on each sampled pull after the first.
The original 103-statement version still visited the whole segment.

**Git scopes** (same script, three demanded scopes: `uncommitted-net`,
`staged`, `committed-net`): 10 Git processes per unchanged scan before and
six after review fixes (one `cat-file`, one filter `config` read, three diffs,
and the untracked listing).

**Container captures**: an unchanged settled file is no longer read in the
container (`capture-container-stat-reuse.test.ts`: four paths, three regular
files answered from their stamps on the second pass, the symlink read).

### Decisions taken

- **L-2.** The signalled-idle read stretches to 30 s
  (`TMUX_HOOKED_IDLE_SAFETY_INTERVAL_MS`) only when the doorbell is
  confirmed, tmux accepted the `session-closed` ring, the transcript is bound
  and the last liveness read said alive. Mail presence takes that last alive
  answer at any age while the tab is in that wait; a wake or container end
  withdraws it at once. A tmux that refuses the hook keeps 2.5 s; an
  unconfirmed doorbell keeps 1 s.
- **S-5.** Each turn's volume items are cached until the ledger writes one of
  their inputs (the turn's operation list, an operation row, a selection one
  of them was read through, or any retirement), bounded at 4,096 turns and
  16 MiB. Each item carries the contribution's measurement id, and a
  superseded measurement is a selection swap, which drops the turn, so a
  cached contribution is never served for a measurement that is no longer
  selected. Segment publication retains a bounded accumulator for the ordered
  prefix, and folds only the mutable suffix on a normal pull. Prefix edits
  and retirement invalidate it. The parity test uses the original ordered
  fold and includes late edits and a segment larger than the turn cache.
- **S-8.** The stamp skip applies on every image, with a full hash every
  10 minutes (`CONTAINER_FULL_HASH_INTERVAL_MS`) and coarse timestamps never
  trusted (a read settles only if its mtime has a sub-second part).

### Deviations from the item

- **S-7, tree comparison reuse.** Commit IDs alone cannot prove the result is
  fresh. Diff attributes and configuration can change in place, and deepening
  a shallow history can move a merge base with both tips fixed. Git still
  shares revision and filter reads within each scan.

- **L-2, pane-activity hook (struck 2026-12-06).** tmux raises activity
  alerts (`alert-activity`) only for attached clients' sessions, and a
  claude-tmux tab's session is detached, so the hook never fires (checked on
  tmux 3.8). What it would have announced is Claude's own work, which
  already rings the doorbell through Claude's hooks; the 30 s safety read
  stays as the backstop.
- **S-8, image capability (struck 2026-12-06).** The capture helper is
  inline JavaScript sent with each `docker exec ... node -e`, not a file in
  the image, so no image can hold an older helper. Coarse timestamps are
  handled in the helper instead, and the periodic full hash bounds the rest.
  No image file changed, so the image smoke does not apply.
- **S-8, pre-existing bug fixed.** The helper's ancestor walk passed a
  Buffer to `process.chdir`, which accepts only a string, so every file
  below the worktree root was omitted from container captures as
  `unreadable` (on the base commit too). It now decodes the directory name
  as UTF-8 and refuses a name that does not round-trip. The new tests
  compare container and host manifests with a nested file.
- **Branch name.** The pipeline named the branch
  (`scope-scans-a68324b6efa2-r1`) without the ID; the ID is in every commit
  title and goes in the PR title.

### Needs live evidence

- L-7's host batch read for a container PR against a real repository with a
  real token: not attempted (it uses the user's GitHub account). The
  agent-side proof is `pr-monitor-container-batch.test.ts` with a stubbed
  reader. Put it in the PR's Needs a look.
- The `session-closed` ring inside a real container on the live stack, and
  the inactive-environment path on a `dev:test` profile (an idle tab, a tab
  whose session ends while unviewed, mail delivered to an idle tab): see the
  work log for what ran.

## Work log

- 2026-12-06: L-2 and L-5 with the tmux harness phase (`372ba7e0c`); L-7
  (`10dc2ba2e`); S-5 and the long-thread harness (`f933a3241`); S-7
  (`41363ef6e`); S-8 and the helper's nested-path fix (`48c2819be`). Docs:
  `change-tracking.md`, `container-lifecycle.md`, `recurring-work.md`,
  `github-pull-requests.md`, `testing-guide.md`, `efficiency-harness.md`;
  to-do 0048 task 12.
- 2026-12-06: the owning tmux suites (`tmux-exec-count.test.ts`,
  `tmux-session.test.ts`) found the ring's install exec outside a
  `tmux-tab-loop` attempt and pane captures adding liveness lines. Fixed in
  `794382535`: the ring is armed on the first signalled idle tick, liveness
  rides on a capture only when it is due, and the fake tmux runs the
  `has-session ; capture-pane` sequence. The baseline figures above are
  unchanged by the fix.
- 2026-12-06: `mise run test:agent:docker:isolated` (the worktree's image
  built, its final-image smoke, the live image qualifications and the Docker
  fixture shards, no agent credentials) passed in 338 s. The `dev:test`
  inactive-environment exercise (an idle claude-tmux tab, a session ending
  while unviewed, mail to an idle tab) was not run: a claude-tmux tab only
  reaches the hooked idle state once its transcript is bound, which needs a
  real Claude turn, and terminal Claude has no fake-model path; it stays
  open under Needs live evidence. The `session-closed` ring itself was
  checked against the host's tmux 3.8 with a private socket.

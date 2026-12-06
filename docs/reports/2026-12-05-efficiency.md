# Efficiency review: runtime, startup and validation cost

Date: 2026-12-05. Checked against `main` at `6c04a7431` (release 2.40.0).
Work items: [`plans/efficiency/0000-index.md`](../../plans/efficiency/0000-index.md).

This is the second whole-repository efficiency review. The first
(`git show 413bd6219:docs/reports/2026-10-27-efficiency.md`) was turned into
batches that have all merged; its closing record is
`git show a58c166fc^:docs/reports/2026-11-06-efficiency-logging-database-outcome.md`.
This review looks for what is inefficient **now**: code added since then,
paths the first review did not reach, and earlier fixes that have regressed or
left a residue. It also covers something the first review did not: how long
and how much machine it takes to validate and ship a change.

## Contents

- [Scope and method](#scope-and-method)
- [Executive summary](#executive-summary)
- [Top opportunities](#top-opportunities)
- [Measurements taken](#measurements-taken)
- [Cross-cutting themes](#cross-cutting-themes)
- [Detailed findings](#detailed-findings)
  - [S. Storage, change tracking and git](#s-storage-change-tracking-and-git)
  - [T. Native-agent transcript pipeline](#t-native-agent-transcript-pipeline)
  - [B. Bridges](#b-bridges)
  - [L. Background loops and external processes](#l-background-loops-and-external-processes)
  - [R. Renderer state and shell re-renders](#r-renderer-state-and-shell-re-renders)
  - [U. Renderer rendering and bundle](#u-renderer-rendering-and-bundle)
  - [G. Gateway and transport](#g-gateway-and-transport)
  - [D. Desktop startup, toolchain, containers and CLI](#d-desktop-startup-toolchain-containers-and-cli)
  - [V. Validation, CI and build](#v-validation-ci-and-build)
  - [M. Measurement tooling](#m-measurement-tooling)
- [Status of the earlier findings](#status-of-the-earlier-findings)
- [Already done well](#already-done-well)
- [Suggested roadmap](#suggested-roadmap)
- [Measuring before changing](#measuring-before-changing)
- [Invariants every fix must keep](#invariants-every-fix-must-keep)
- [Not covered](#not-covered)
- [Unverified leads](#unverified-leads)

## Scope and method

The repository (about 1.5 million lines of non-test TypeScript) was split into
nine areas, each read by its own reviewer in parallel:

1. Backend gateway and transport, push events, federation relays, terminals.
2. Native-agent transcript and session pipeline, HTTP bridge provider, OpenCode.
3. The five bridges (Claude, Codex, Cursor, Pi, ACP).
4. Renderer state: stores, hooks, node scopes, shell components.
5. Renderer rendering: chat, markdown, diffs, file tree, terminal, bundle.
6. Storage, change tracking, git scans and file endpoints.
7. Backend background loops and external process use.
8. Desktop shell and startup, toolchain, Docker image and container start,
   protocol package and CLI.
9. Test suite, CI and build.

Each reviewer was given the earlier report and its outcome record, told not to
re-report fixed work, and required to cite code it had opened and to look for
the mitigation that would make a finding false before reporting it.

How to read the evidence labels on each finding:

- **[measured]**: a figure in the finding was measured during this review on
  the review host (Apple M5 Pro, 18 cores, 64 GB, macOS; worktree on an
  external volume). See [Measurements taken](#measurements-taken).
- **[re-checked]**: after the reviewer reported it, the cited code was opened
  a second time for this report and the mechanism confirmed.
- No label: traced by one reviewer with file and line citations, not opened a
  second time.

Except where a finding says **[measured]**, impact is reasoned from the code:
how often the path runs, what it scales with, and how large its inputs are
bounded to be. Treat those ratings as priorities for measurement, not as
measured costs.

Ratings:

- **Impact.** High: runs continuously or on every user action and scales with
  history, environments, tabs or files. Medium: runs often with a smaller
  working set, or is large but occasional. Low: occasional and bounded.
- **Confidence.** High: the mechanism was traced end to end. Medium: the
  mechanism is clear but frequency or size depends on the workload. Low:
  inferred.
- **Size.** Small: a local change in one or two files. Medium: several files
  or a new small mechanism. Large: a structural change.

Finding IDs use one letter per area (`S-1`, `T-1`, …) so they cannot be
confused with the earlier report's `ST-1`, `TX-1`, `BR-1`, `WEB-1`, `GW-1`,
`BG-1` and `DK-1`, which are cited here as "earlier ST-1" and so on.

**Tracked** names the to-do that already covers a finding. Most findings are
not tracked anywhere. This report creates no to-dos; the work items in
[`plans/efficiency/`](../../plans/efficiency/0000-index.md) assign every finding
to an item.

## Executive summary

The earlier review's fixes hold. Conditional reads, revision tokens, keyed row
reads, the delta base ring, incremental stream decoding, stamp-based toolchain
verification and the batched activity sweep are all present and working, and
the recurring-work harness shows the idle cost of a container environment at a
fraction of what it was (see [Measurements taken](#measurements-taken)).

What costs time now falls into seven groups:

1. **Synchronous work that freezes the backend's event loop.** A warm
   change-tracking capture walks the whole worktree as one unbroken chain of
   synchronous system calls: 0.9 to 1.0 s for this checkout with timers not
   firing once (S-1, measured). Kanban ticket writes parse, clone and
   re-serialise every project's board (S-2), the PR monitor parses a whole
   board every 20 s per open PR (S-3), and every pane-layout write, focus
   changes included, loads and re-serialises every environment's layout (S-4).
2. **Hot read paths that spawn processes or repeat requests.** Every
   transcript or state read of a container session re-runs the whole bridge
   start command, with several `docker exec` and `docker port` calls (T-1).
   Build pipelines re-read two or three bridge side routes every 1.5 s because
   the revision gate built for the client view never engages for them (L-1).
   OpenCode sessions make about eight HTTP requests per observer round, four
   of them the same session read (T-2).
3. **Per-token work in bridges that grows with history.** The Cursor SDK's
   own store re-reads, re-parses and rewrites a whole event file with an fsync
   on every stream update (B-1). The Claude bridge does two locked file
   rewrites and two directory listings per Bash tool call (B-2). The Codex
   bridge republishes unchanged sub-agent cards every 2 s, which makes the
   backend re-read the transcript for nothing (B-3).
4. **Renderer re-renders with no memo boundary to stop them.** The root
   component subscribes to the whole environments array, so any field change
   on any environment re-renders the shell, the action bar and the sidebar
   (R-1, R-2). Derived transcript rows get a new object on every projection
   update, which defeats the row memo (U-1). The React Compiler's lint rules
   are enforced as errors but the compiler is not in the build, so the only
   memoisation is what is written by hand (U-3).
5. **The startup bundle has regrown.** The renderer's startup closure was cut
   from 4.23 MB to 2.55 MB on 2026-11-04. Today's build measures 4.01 MB
   (1.24 MB gzip). The guard test checks module names, not size, so it still
   passes (U-2, measured).
6. **Serial startup.** No window is created until a chain of awaited steps
   finishes: a toolchain check that runs twice, a macOS permission splash, the
   backend's synchronous login shell, about 35 serial `init()` steps including
   a terminal-history scan and a per-environment tmux sweep, and connection
   setup (D-2 to D-5, D-9, D-10, L-3). Container start has the same shape
   (D-1, D-6 to D-8).
7. **Validation throughput.** Static checks are no longer a cost: format,
   lint, guards and an uncached typecheck of every package each finish in
   under 7 s (measured). The test run is the cost. One complete run holds a
   host-wide lock, on a plan capped at 8 workers that gives the root group one
   worker on any host size (V-1). CI restores no Turbo or dependency cache,
   builds the backend bundle three times per run and runs six narrow jobs on
   documentation-only changes (V-2 to V-4).

One tooling defect was found on the way: `mise run efficiency:baseline`, the
instrument the repository uses to qualify efficiency changes, exits 1 on the
current tree after writing its report (M-1, measured).

## Top opportunities

Ordered by expected payoff for the effort.

| # | Finding | Impact | Size | Notes |
| --- | --- | --- | --- | --- |
| 1 | S-1: yield to the event loop during a warm host capture | High | Small | Measured 0.9–1.0 s freeze per pass on a 13,822-file checkout. |
| 2 | T-1: reuse the checked bridge connection for container reads | High | Medium | Removes several Docker process spawns from every read of every container session. |
| 3 | R-1, R-2, R-5: stop the shell re-rendering on every environment change | High | Small–Medium | Three hooks at the root subscribe to the whole environments array. |
| 4 | S-2, S-3, S-4: row-level Kanban and pane-layout writes; cache the PR monitor's task lookup | High | Medium | The documented board size is 6.5 MB; each ticket write makes several passes over it. |
| 5 | U-2: restore the startup closure and give its guard a size budget | Medium–High | Medium | 4.01 MB today against 2.55 MB a month ago. `effect` and 162 protocol modules are in it. |
| 6 | L-1: let pipeline passes use the state revision gate | Medium–High | Small–Medium | Three or four bridge requests per pass, 40 passes a minute, per active pipeline. |
| 7 | B-1: append-only run-event writer for the Cursor bridge | High | Medium | Per-token whole-file rewrite with fsync inside a third-party SDK. |
| 8 | V-1, V-2: give the root test group more than one worker; size the CI workspace shard for its runner | High (throughput) | Small | Every pipeline's validation waits on the one-worker lane and the host-wide lock. |
| 9 | U-1: keep derived transcript row identity | Medium–High | Medium | Mail, goal, sub-agent, background-task and artifact rows re-render on every token batch. |
| 10 | B-2, B-3: stop per-Bash-call preference rewrites (Claude) and unchanged sub-agent republishing (Codex) | Medium–High | Small | Both are small local changes. |
| 11 | D-2, D-5, L-3, D-9: take blocking steps off the launch path | Medium | Small each | Async login shell, background history prune and tmux sweep, one toolchain pass. |
| 12 | G-1: compress responses relayed through a command node | High for relayed remote clients | Medium | The leaf compresses, the command node decodes and forwards identity bytes. |
| 13 | R-3: reconcile only the tool rows a change event names | Medium–High | Medium | One RPC plus a re-render of every mounted tool row per event. |
| 14 | V-3, V-4: CI caches and path-gated narrow jobs | Medium | Small–Medium | About 29 merges a day; every run starts cold. |
| 15 | S-5: memoise finished turns' operation volume | Medium–High for long threads | Medium | Cost per tool call grows with the whole thread segment. |
| 16 | L-2, L-5: relax the idle tmux tab poll | Medium | Small–Medium | 24 `docker exec` a minute per idle container tab, viewed or not. |
| 17 | D-1, D-6, D-7, D-8: container start | Medium | Small–Medium | About ten serial Docker calls and a helper container the benchmark never counts. |
| 18 | M-1: make the efficiency harness exit 0 | Low (tooling) | Small | `--fail-on-change` cannot be trusted while it exits 1 for another reason. |

## Measurements taken

All on the review host named above, at `6c04a7431`, with the nine reviewers
running at the same time (load average about 9). Artifacts are under
`output/efficiency/review-2026-12-05/` and `output/benchmarks/`, which Git
ignores.

### Static checks

| Command | Result | Wall time |
| --- | --- | --- |
| `mise run format:check` | pass | 1 s |
| `mise run lint` | pass | 3 s |
| `mise run guards` | pass | 6 s |
| `mise run typecheck` | pass | 5 s |
| `bunx turbo --cwd . run typecheck --force` (no cache) | pass | 3.2 s |

Each ran through `test:logged`. Static checks are not worth optimising; the
duplicated typechecks in V-9 cost seconds.

### Renderer bundle

`bunx vite build` in `apps/web` (6,303 modules transformed, 300 output files,
27.5 MB in total, most of it Monaco workers and fonts that load on demand).
The startup closure is the entry chunk, `renderer-entry` and everything they
import statically:

| Point | Chunks | JS bytes | Gzip bytes |
| --- | --- | --- | --- |
| Before the earlier WEB-9 fix (recorded) | 94 | 4.23 MB | 1.28 MB |
| After it, 2026-11-04 (recorded) | 89 | 2.55 MB | 0.80 MB |
| This build | 94 | 4.01 MB | 1.24 MB |

The recorded rows are from the outcome record and the retired to-do 1202
(`git show a58c166fc^:docs/todo/cross-cutting/1202-efficiency-review-follow-ups.md`). Largest chunks in
today's closure: `renderer-entry` 1,764 KiB, `pane-layout` 1,008 KiB, `stores`
289 KiB, `domain-adapter-usage-ring` 289 KiB (the last is `modulepreload`ed
from `index.html`).

A second build with source maps attributes each chunk to its sources. The
figures are source bytes before minification, comments included, so they show
proportion, not shipped size:

| Chunk | Largest contributors |
| --- | --- |
| `pane-layout` (369 modules) | `packages/protocol` 79% (contract domains 908 KiB, graphs 361 KiB, rich interactions 225 KiB, `native-agent.ts` 134 KiB, `build-pipeline.ts` 111 KiB) |
| `domain-adapter-usage-ring` (146 modules) | `effect` 84% (71 modules; `Schema.js` 357 KiB, `Effect.js` 282 KiB), protocol log vocabulary 208 KiB |
| `stores` (75 modules) | `packages/protocol` 66%, of which graphs 548 KiB |
| `renderer-entry` (632 modules) | `react-dom` 11%, `components/layout` 9%, protocol 8%, hooks 7%, environments 5%, federation 4%, `react-resizable-panels` 4% |

### Efficiency counters harness

`mise run efficiency:baseline` ran all 15 workloads and wrote its report, then
exited 1 (M-1). Counters that bear on findings:

| Workload | Case | Result |
| --- | --- | --- |
| a | unchanged read with a revision, 100 and 1,000 messages | 0 message visits |
| f | changed read, 100-message window, one changing tail | 1 row serialised |
| g | frontend accounting, tail update with 8 MiB of history | 1 message visit |
| j | 40 observations of one growing message | patches are 6–16% of the whole-message bytes |
| k | activity sweep, 100 sessions | 2 bridge requests (102 against an older bridge) |
| l | file tree, 20 reads, watched and unchanged | 1 walk |
| n | pipeline checkpoints, moving session, 20 passes | 20 whole `/messages` reads (4.87 MB), 20 chunk writes (4.69 MB), 40 fsyncs |
| m | reviewer window, moved, 11 reads | 1.23 MB to the client (the whole 100-message window each time) |

Workloads a to l confirm the earlier fixes. Workload n is finding T-9.

### Recurring-work harness

`apps/backend/scripts/recurring-baseline.ts` models ten idle minutes per
scenario. Physical work per idle minute:

| Scenario | `docker exec` | `git` | `gh` |
| --- | --- | --- | --- |
| 1 local environment, no client | 0 | 2.1 | 0 |
| 10 local environments with PRs | 0 | 20.7 | 12.6 |
| 1 container, 1 client | 76.2 | 0 | 0 |
| 10 containers with PRs | 655.2 | 0 | 0 |
| 50 containers with PRs, 1 client | 3,296.2 | 0 | 0 |
| The same with the Claude state signal | 396.0 | 0 | 0 |
| The same with the state and worktree signals | 231.1 | 0 | 0 |

The backend installs both signals outside tests (`backendClaudeStateSignal`,
`apps/backend/src/core/claude-state-signal.ts:200-201`), so the last row is
the production shape: about 4.6 execs a minute per idle container. The harness
drives the Claude state poll, not the per-tab tmux loop of L-2, and models the
native sweeps from their nominal cadence only.

### Warm capture walk

A micro-check called the real `confinedRead`
(`apps/backend/src/core/change-tracking/confined-read.ts`) with a
`skipRead` that always returns true, once per tracked path of this checkout,
awaiting each call, while a 2 ms timer chain counted its own ticks:

| Pass | Paths | Stat-skipped | Wall time | Timer ticks during the walk |
| --- | --- | --- | --- | --- |
| 0 | 13,822 | 13,821 | 967 ms | 0 |
| 1 | 13,822 | 13,821 | 974 ms | 0 |
| 2 | 13,822 | 13,821 | 911 ms | 0 |

This exercises the read primitive in a loop, not the whole capture. The other
awaits in the capture loop were read as already-resolved promises (S-1).
`docs/architecture/change-tracking.md` records a warm 10,000-file capture at
113–200 ms p50 on an internal disk; the external volume here is slower.

## Cross-cutting themes

### C1. The event loop is the shared resource

`bun:sqlite`, `JSON.parse` of a multi-megabyte store, `execFileSync` and a
chain of synchronous file system calls all hold the one thread that serves
every window, terminal and bridge. The earlier review fixed the keyed reads;
what remains is whole-store *writes* (S-2, S-4), a whole-board parse on a
timer (S-3), a walk that never yields (S-1), terminal checkpoint
serialisation (G-4) and a synchronous login shell at start (D-2). To-do
[0741](../todo/cross-cutting/0741-backend-responsiveness-under-load.md)
tracks backend responsiveness in general; none of these five is named in it.

### C2. A good mechanism exists but a newer path does not use it

| Mechanism that exists | Path that bypasses it |
| --- | --- |
| Bridge state revision gate (`http-bridge/state-revision.ts`) | Build-pipeline passes (L-1) |
| 2 s healthy-reuse window for local bridges | Container bridges (T-1) |
| `updateStoreRow`, `loadStoreRow` | Kanban, pane layouts, coordinator workflows (S-2, S-4, S-10) |
| `startCoordinatedPoll` (no reads while hidden) | Three newer renderer polls (R-8, R-9, R-10) |
| `BoundedTextAppender` | Two newer ACP chunk kinds (B-8) |
| `markStateChanged` (state-only revision) | ACP usage updates (B-4) |
| Cached `presentPeerMailRows` | The native tab, which calls the uncached variant (U-1) |
| Host stat-stamp skip for captures | Container captures (S-8) |
| Batch PR reader | Container PRs (L-7) |
| Arm-to-earliest-due timer (`scheduled-jobs`) | Two always-on 5 s sweeps (L-10) |
| `useHydrateOncePerEnvironment` id keying | The same hook's whole-array subscription (R-1) |

Most of these are small changes because the efficient version is already
written and tested.

### C3. Reference identity decides whether work repeats

In the renderer and in two bridges, a fresh object for unchanged content is
what triggers the downstream work: derived transcript rows (U-1), activity
snapshots and pipeline Sets (R-2, R-6), portal state (R-4), equal-revision
tool presentations (R-3), and Codex sub-agent cards, where the new object is
stored before the fingerprint comparison returns (B-3). The fix in each case
is to return the previous object when the content is equal.

### C4. Serial awaits on a launch path

Desktop launch, backend `init()`, container start and the egress gateway boot
are each a chain of awaited steps where several are independent of each other
(D-1, D-4, D-6, L-3). None of the chains is measured end to end: the
container benchmark covers only gateway to ready (D-1), and there is no
launch-time measurement at all.

### C5. Guards that check names, not budgets

`startup-closure.test.ts` pins eight modules and five packages, and all of
them are still out of the startup graph, while the closure grew by 57%
through barrels and dialogs (U-2). `ledger-scan-plans.test.ts` flags `SCAN`
but not an index search that visits every row of a worktree (S-12). A byte or
row budget catches what a name list cannot.

## Detailed findings

Paths are relative to the repository root. Within each area the findings are
ordered by value.

### S. Storage, change tracking and git

#### S-1 A warm host capture walks the whole worktree without yielding **[measured] [re-checked]**

- **Where:** `apps/backend/src/core/change-tracking/capture.ts:904-946`
  (describe loop, batch of one path for the host executor),
  `change-tracking/confined-read.ts:95-135` (`openSync`, FFI `openat`,
  `fstatSync`, return on `skipRead`), `change-tracking/object-store.ts:247-251`
  (`reuse` returns a resolved promise for a recently fenced object).
- **What happens:** `HostCaptureExecutor` runs in the backend process although
  its `kind` is `"host-worker"`. For a file whose stat stamp is unchanged and
  whose object was fenced recently, every `await` in the loop settles without
  real I/O, so the walk over every candidate path is one chain of microtasks
  made of synchronous system calls. Timers, sockets and SQLite callers wait
  until it ends. It runs on each hint-driven provisional pass (at most one a
  second per local worktree with a running turn,
  `policy-registry.ts:100`), and at turn start, end and restore. Neither
  `capture.ts` nor `confined-read.ts` contains a `setImmediate` or other
  yield.
- **Impact / Confidence:** High / High on the mechanism; the duration depends
  on file count and disk (0.9–1.0 s here, see
  [Warm capture walk](#warm-capture-walk)). Captures are hint-gated, so an
  idle worktree pays nothing.
- **Fix (Small):** yield with `setImmediate` every N files or every few
  milliseconds in the host describe loop. Keep byte-budget accounting
  sequential and the inventory recheck as the consistency decision.
- **Tracked:** no. It is a side effect of the earlier ST-1 fix (the stat
  skip), which works as intended.

#### S-2 Every Kanban ticket write parses, clones and re-serialises every project's board **[re-checked]**

- **Where:** `apps/backend/src/core/storage/kanban-board.ts:74-76`
  (`loadTasks` loads the whole store) and `:103-140` (`commit` saves it),
  `storage/context.ts:935-938` (`structuredClone` of the buffered value),
  `storage/database.ts:935-949` (decompose and whole-store compare), eleven
  writers in `storage/kanban.ts`, and `kanban.ts:162-166` (`getKanbanTask`
  loads everything to find one ticket; about 15 callers).
- **What happens:** a comment, move, label, PR metadata update or criteria
  check does a `JSON.parse` of every row of every project, a `structuredClone`
  of the array, a `JSON.stringify` of every row and a string compare against
  the cached rows. Only the changed row reaches SQLite; the waste is
  synchronous CPU under the Kanban lease.
  `docs/architecture/storage.md:282-285` records 871 rows and 6.5 MB on the
  maintainer's machine, where a 5.5 MB select alone held the loop for
  250–450 ms.
- **Impact / Confidence:** High at the documented size / High.
  `getKanbanTaskCreatedAt` on the next line already reads one row.
- **Fix (Medium):** read the ticket with `loadStoreRow` (or the project with
  `loadStoreRowsByOwner` where column order matters) and commit with one
  synchronous transaction that does `updateStoreRow` on the ticket plus the
  `kanban-sync` document write. Keep the board and sync store in one commit,
  the lease as the single writer discipline, and the legacy duplicate-id
  fallback.
- **Tracked:** no. Earlier ST-10 covered environments, sessions and drafts.

#### S-3 Each open-PR check parses the whole project board to find one task **[re-checked]**

- **Where:** `apps/backend/src/core/commands/pr-monitor.ts:57-76`
  (`findKanbanTaskForEnvironment`), called from
  `git/pr-monitor.ts:1556-1566` on every `open` detection;
  `storage/build-pipelines.ts:540-548` (fallback clones every pipeline of the
  project).
- **What happens:** every board row of the project is parsed and normalised,
  then searched for one `environmentId`. With no match, every pipeline of the
  project is `structuredClone`d. It runs before the unchanged-state early
  return, on every successful check: every 20 s per environment with an open
  PR, 2 min once quiet.
- **Impact / Confidence:** Medium–High / High.
- **Fix (Small–Medium):** remember the task id per monitor entry with the
  Kanban and pipeline store revisions it was read at; re-read by
  `loadStoreRow` only when a revision or the detection's `(url, state)`
  moves. Use `listBuildPipelinesForEnvironment` for the fallback.
- **Tracked:** no.

#### S-4 Every pane-layout write, focus changes included, loads and re-serialises every environment's layout **[re-checked]**

- **Where:** `apps/backend/src/core/storage/sessions.ts:400-428`
  (`savePaneLayout`; its own comment calls it "a high-churn record") and ten
  more load-and-save sites in the same file.
- **What happens:** each tab open, close, move or selection parses every
  environment's layout, uses one, then stringifies them all to find the one
  changed row, inside a cross-process lease. `getPaneLayout` already reads one
  row, and `pane-layouts` is a record store that `updateStoreRow` handles.
- **Impact / Confidence:** Medium / High.
- **Fix (Medium):** one shared helper using
  `updateStoreRow(paneLayoutsFile, environmentId, …)`, with the revision
  compare-and-swap, the container-generation guard and
  `preserveBackendTabMetadata` inside the row's mutate. Convert all eleven
  sites together so the store keeps one kind of writer.
- **Tracked:** no. **Earlier ST-10 is not fixed here**: its citation was the
  pane-layout load-and-save, which is unchanged; the outcome record marked it
  done on the strength of the session and draft rows.

#### S-5 Operation volume is recomputed over every operation of the thread segment on each evidence pull

- **Where:** `apps/backend/src/core/change-tracking/service.ts:994`,
  `:1028-1066`.
- **What happens:** for each dirty turn, `publishVolumes` loads up to 10,000
  turns of the thread segment and, for every turn, parses its `turnops:` row
  and runs one ledger read per operation, all synchronous SQLite. It runs on
  every ingest round with a dirty live operation (about every 2 s while frames
  arrive). Cost per tool call grows linearly with the segment's history, so a
  long thread pays quadratically over its life.
- **Impact / Confidence:** Medium–High for long threads / High on the
  mechanism. The ledger-scale harness uses 8 turns of 4 edits and does not
  reach it.
- **Fix (Medium):** cache each finished turn's contribution by its
  measurement id, bounded, and add the live turn's delta; or recompute the
  total only at turn end.
- **Tracked:** no.

#### S-6 to S-15

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| S-6 | Every local diff scan spawns 2–3 extra git processes for a baseline check whose inputs rarely change | `apps/backend/src/core/diff-stats-tracking.ts:273-276`, `:543-587`; `diff-baseline.ts:62-92` | Medium / High | Memoise on `(HEAD oid, target-ref oid, createdFromCommit)` (Small) | No |
| S-7 | Each demanded Git scope reruns its own 3–6 process pipeline after every environment scan, unchanged scans included; each is its own `docker exec` in a container | `change-tracking/service.ts:501`; `change-tracking/git-scopes.ts:269-281`, `:304-333` | Medium / High | Share HEAD and filter reads across scopes in one pass; skip tree-mode scopes whose oids did not move (Medium) | No |
| S-8 | Container captures still read and hash every file on every capture (up to every 5 s in a running turn) | `change-tracking/capture.ts:556-560`, `:691-700` | Medium / Medium on benefit | Pass each path's previous stamp to the in-container helper (Medium) | Documented limitation only |
| S-9 | Content-only edits are classified as tree changes and re-walk the file tree with no minimum gap while the Files panel was read in the last minute | `worktrees/watcher.ts:229-230`; `worktrees/tree-snapshots.ts:274-279` | Low–Medium / Medium | Set `tree` only for renames or a null filename (Small) | No |
| S-10 | The coordinator store is decoded whole on every read: every 2 s by the activity sweep and twice per mailbox sync; its workflow records live in one document | `storage/coordinators.ts:84-157`; `native-agent/launch-activity-reconciler.ts:724-738`; `storage/agent-mail-directory.ts:396-397` | Low–Medium / High | Serve readers from a snapshot keyed on the store revision (Small); later make workflows a row collection (Medium) | Partly, [6660](../todo/coordinator-and-multi-review/6660-c3-sweep-and-reads-follow-ups.md) task 1 (pruning only) |
| S-11 | Every evidence pull writes a ledger row even when nothing changed, about every 2 s per environment and provider | `change-tracking/service.ts:770-773`; `change-ledger.ts:347-353` | Low–Medium / High | Skip when this process already recorded the key (Small) | No |
| S-12 | `closeWindow` visits every tool window the worktree has in the ledger; the plan test passes because it is an index search, not a scan | `change-tracking/change-ledger.ts:1187-1193` | Low–Medium / High | Index on `(worktree_id, closed_seq)` and split the query (Small) | No |
| S-13 | `updateStoreRows` drops the whole-store row cache that `updateStoreRow` carries forward, so the next mail snapshot re-selects every row | `storage/database.ts:1305-1307` against `:1183-1197` | Low at known sizes / High | Publish a copied map with the written rows replaced (Small) | Related to [6760](../todo/cross-cutting/6760-agent-mail-store-split-thresholds.md) |
| S-14 | Each PR-monitor sync spawns two git processes per project-home environment, unbounded | `git/pr-monitor-runtime.ts:199-212`; `commands/pr-monitor.ts:616-621` | Low / High | Bound the concurrency and reuse a short-lived result (Small) | No |
| S-15 | Editor file reads and writes decode every environment and run a synchronous `realpath` per environment | `commands/registry-terminal.ts:267-277` | Low / High | Compare resolved strings first; canonicalise asynchronously on a miss (Small) | No |

### T. Native-agent transcript pipeline

#### T-1 Container sessions run the whole bridge start command on every transcript and state read **[re-checked]**

- **Where:** `apps/backend/src/core/native-agent/provider-registry.ts:115-147`
  (`resolve` always re-resolves the connection before trusting the cached
  provider), `native-agent/service.ts:1070-1118` (`bridgeConnection` invokes
  `start_<agent>_server` for a container),
  `commands/registry-servers.ts:265-286` (the Claude start path: account
  reconcile, login sync, tool connection, config load, server start),
  `commands/containers.ts:919`, `:1004`.
- **What happens:** each progressive read resolves its session first, and for
  a container that means the full start command. On the healthy path that is
  several `docker exec` calls (account marker, login marker, token file,
  agent-tools fingerprint), a `docker port`, two HTTP probes and config reads,
  serialised per `agent:container`. A live-update round makes two reads, so
  two resolutions; the push observer reads as often as every 150 ms while a
  turn streams. The 2 s healthy-reuse window
  (`LOCAL_SERVER_HEALTHY_REUSE_MS`, `local-server-runtime.ts:69-76`) applies
  only to local bridges; its comment says every native read resolves through
  the start command. The exact number of spawns per resolution was not
  counted for this report.
- **Impact / Confidence:** High / High on the mechanism, unmeasured in size.
  The earlier review put one `docker exec` at about 19 ms of host CPU.
- **Fix (Medium):** remember the last fully checked `{hostPort, authToken}`
  per `agent:container` and return it without Docker calls for a short
  window. Invalidate on stop or restart, account or credential-mode change,
  container lifecycle change and any failed or 401 bridge request. Keep the
  full path for dispatching mutations. A replaced bridge must be noticed by
  the first read after the window or after a failed request.
- **Tracked:** no. No harness workload covers it.

#### T-2 OpenCode sessions make about eight HTTP requests per observer round, four of them the same session read

- **Where:** `apps/backend/src/core/opencode2/transcript-snapshot.ts:406-418`,
  `opencode2/provider.ts:408-431`, `opencode2/session-state.ts:98-166`,
  `opencode2/features.ts:334-338`, `opencode2/interactions.ts:147-153`.
- **What happens:** OpenCode observers stay on the cadence (500 ms running,
  1.5 s idle, then a quiet ladder). One idle round issues `getSession` four
  times, `listMessages` twice, and the permission and form lists.
  `OpenCode2Client.getSession` has no cache or in-flight join. A changed read
  re-normalises the whole window (up to 199 rows).
- **Impact / Confidence:** Medium / High on the request count.
- **Fix (Medium):** read the session once per round; answer state from a view
  keyed on the session revision while the event stream is live; move the
  transcript's `getSession` after the `unchanged` check.
- **Tracked:** the cadence only, as an open question in to-do 8102 (retired), now in
  [push-events.md](../architecture/push-events.md#open-questions).

#### T-3 to T-9

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| T-3 | Each composer control change does two full 513-row projection reads (before and after the change); with T-1 a container change also runs three start commands | `native-agent/session-operations.ts:732-738`, `:845`; `native-agent/full-projection.ts:247-253` | Medium–Low / High | Validate against the state view's composer; return a tail-limited projection (Small–Medium) | No; residue of earlier TX-2 |
| T-4 | The push observer ignores which part a bridge hint named, so a transcript-only hint also runs a full state read, and the reverse | `push/native-session-push-topic.ts:353-383`, `:481-551` | Low–Medium / High | Read only the named parts on a bridge hint (Small–Medium) | No |
| T-5 | The state token hashes the whole state view (models and queue included) on every read, `unchanged` answers included | `native-agent/progressive-session-state.ts:481-483` | Low / High | Reuse the previous view and token when the bridge said `unchanged` and backend inputs match (Small) | No; earlier TX-5's remaining part |
| T-6 | `recordObservedSettled` serialises the whole projection (up to 512 KiB) only to size it, on unchanged reads too | `native-agent/progressive-reads.ts:222-246` | Low / High | Charge the per-row memo already used for the cache (Small) | No |
| T-7 | The artifact ledger revision is read four times per transcript read, each an uncached SQLite point read with a JSON parse | `native-agent/progressive-transcript.ts:1286`, `:1338`, `:1378`, `:672` | Low / High | Read once per read and pass it through (Small) | No |
| T-8 | Smaller leftovers: `pruneToolDetailCache` spreads up to 4,096 keys per eviction; the observer's own delta is computed then discarded | `native-agent/projection-parts.ts:516-531`; `progressive-transcript.ts:1689` | Low / High | Iterate and break; skip the delta (Small) | No |
| T-9 | **[measured]** While a pipeline session moves, each persist boundary (5 s) reads the whole transcript through `/messages` and rewrites the active turn's unsealed chunk with two fsyncs: 4.87 MB read and 4.69 MB written over 20 passes of a 200-message fixture | `build-pipeline/service-supervisor.ts:1406-1433`; `build-pipeline/transcript-store.ts`; `service-helpers.ts:635` | Low–Medium / Medium (function-level measurement; sealed chunks are already reused) | Refresh from the v2 window or a history cursor; seal the tail at row boundaries inside a long turn (Medium) | No |

### B. Bridges

#### B-1 Cursor: the SDK's store re-reads, re-parses and rewrites the whole run-event file, with fsync, on every stream update **[re-checked]**

- **Where:** `bridges/cursor-bridge/src/sdk-runtime.ts:38-42`
  (`new JsonlLocalAgentStore(...)` wrapped by `observeOrphanedRunClosures`),
  `bridges/cursor-bridge/src/orphaned-runs.ts:52-74` (the proxy intercepts
  only `runs.update`), and the pinned `@cursor/sdk` 1.5.3 bundle, whose
  `runEvents.append` reads all of `run_events.ndjson`, parses every line,
  scans for the idempotency key, computes the next sequence with a filter and
  reduce over all events, pushes one record and rewrites the whole file.
- **What happens:** the SDK's send loop awaits this for text, thinking and
  partial-tool-call deltas and tool start and end, so it runs once per stream
  update. The file holds events for every run of every agent in the bridge's
  state directory, and the only bridge-side deletion found is on rewind, so
  cost per delta grows with all history. All store operations share one
  process-wide promise queue, and because the SDK awaits the append it also
  back-pressures the stream. `persistRunEvents` is not set anywhere in the
  bridge and the SDK defaults it on.
- **Impact / Confidence:** High / High on the mechanism (read from the
  shipped bundle); real file sizes were not measured.
- **Fix (Medium):** in the existing store proxy, replace `runEvents.append`
  with an append-only writer: in-memory per-run sequence and idempotency
  keys, one appended line, the same record shape. Turning
  `persistRunEvents` off is an alternative only after validating
  `recoverActiveRun` and the `run.stream()` drain. Keep "the interaction
  callback never awaits", at-most-once dispatch and replay on recovery. Also
  worth an upstream report.
- **Tracked:** no.

#### B-2 Claude: every Bash tool call does two awaited, file-locked rewrites of the session preference file, each with a directory listing

- **Where:**
  `bridges/claude-bridge/src/services/session-manager-prompt-hooks.ts:243-272`,
  `session-manager-background-tasks.ts:416-438`,
  `session-preferences.ts:487-548`, `:754-846`.
- **What happens:** `shellTaskHooks` matches `^Bash$` on every query.
  PreToolUse awaits `recordShellCommand`; PostToolUse awaits
  `recordShellResult`. Each takes a lock file (`mkdir`, a staging file with
  `link` and `rm`, a `stat`, a heartbeat interval), reads and parses the
  preference file, writes a temp file and renames. Taking the lock runs
  `readdir` on the shared preferences directory, which holds one file per
  session that ever stored a preference. The PreToolUse write is awaited
  before the tool runs.
- **Impact / Confidence:** Medium–High (Bash is the most common tool) / High.
- **Fix (Small–Medium):** keep shell command details in memory and persist
  only when a background task correlates, or coalesce queued updates per
  session; do not await the durable write in PreToolUse; reclaim staging
  files once at start-up or only on `EEXIST`. Keep the lock and durability
  for dispatch-journal writes.
- **Tracked:** no.

#### B-3 Codex: unchanged sub-agent cards are re-serialised and republished on every 2 s probe **[re-checked]**

- **Where:** `bridges/codex-bridge/src/codex-collaboration.ts:517-546`
  (`reconcileCodexSubagentTimeline` calls `currentParts.set(key, part)`
  before comparing the fingerprint),
  `bridges/codex-bridge/src/messages/render-turn.ts:484-500`,
  `app-server-runtime-rows.ts:393-415`.
- **What happens:** while any sub-agent card is unsettled the probe re-arms
  every 2 s. Each probe builds fresh part objects, stringifies every card for
  a fingerprint and stores the new object even when the fingerprint matches.
  Published-part comparison is by reference for non-text parts, so the row's
  revision moves and `message.patched` is emitted: an observe frame, a backend
  transcript re-read, a summary rebuild and gzip, with nothing new.
- **Impact / Confidence:** Medium–High for long sub-agent turns / High.
- **Fix (Small):** return before `currentParts.set` on a fingerprint match;
  use a cheap signature (state, action count, last action id and length)
  instead of whole-card JSON.
- **Tracked:** no. The same class as earlier BR-7, which is fixed for tool
  cards only.

#### B-4 to B-14

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| B-4 | ACP: `usage_update` and `state_update` bump the *transcript* revision and take the 25 ms whole-state write path, not the 1 s streaming path | `bridges/acp-bridge/src/acp-context.ts:1815-1852`; `acp-session.ts:2041-2055` | Medium / Medium | Use `markStateChanged` and `scheduleStreamingPersist` (Small) | Write cost in [5900](../todo/agent-engines/5900-acp-state-write-cost-at-the-cap.md); these triggers are not |
| B-5 | **[re-checked]** Codex: `thread/resume` asks app-server for the full turn history and adapts every item; no caller reads it (transcripts hydrate from the rollout) | `bridges/codex-bridge/src/engine/app-server-engine.ts:2085-2107`; no `excludeTurns` outside generated types | Medium / High that it is unused | Send `excludeTurns: true` on resume and fork; drop `extractTurns` (Small); confirm the pinned app-server honours the flag | No |
| B-6 | Codex: the transcript catalogue re-reads a 64 KiB head of every rollout on disk, one file at a time, with a 2 s lifetime and seven eager invalidations | `bridges/codex-bridge/src/history/rollout.ts:432-537`; `transcript-cache.ts:1073-1104` | Medium on large Codex homes / Medium | Memoise the small derived metadata per path on size and mtime; bounded concurrency (Medium) | No |
| B-7 | Cursor: each transcript read after a change re-serialises every sub-agent child part of the live rows (128 children, up to 4 MiB per task) | `bridges/cursor-bridge/src/transcript.ts:102-180`, `:556-584` | Medium / Medium | Per-(row, parent) byte totals, invalidated on revision (Medium) | No |
| B-8 | ACP: two newer chunk kinds re-encode the whole accumulated text three times per chunk (quadratic), and look up the row from index 0 | `bridges/acp-bridge/src/acp-stable-updates.ts:376-399`, `:526-533` | Low–Medium (Antigravity only) / High | Use `BoundedTextAppender`; check the last row first (Small) | No |
| B-9 | ACP (Antigravity): `GET /global/models` starts and tears down an agent child on every call | `bridges/acp-bridge/src/acp-persistence.ts:83-130` | Low–Medium / Medium | Short reuse, invalidated on sign-in change (Small) | Not listed in [8320](../todo/agent-engines/8320-antigravity-live-qualification.md) |
| B-10 | Cursor: `/session/list` re-reads and re-parses the whole `agents.ndjson` twice per listed agent (up to 2,000) | `bridges/cursor-bridge/src/agent-session.ts:950-1022` | Low–Medium / High | List once per request and index by id (Small) | No |
| B-11 | Codex: every prompt dispatch spawns `/bin/sh` to re-read the managed environment | `bridges/codex-bridge/src/runtime-env.ts:104-130` | Low–Medium / High | Skip when the script's stat is unchanged (Small–Medium) | No |
| B-12 | Cursor: each persist re-encodes every session and fsyncs; a measured shell command triggers one with no delay | `bridges/cursor-bridge/src/persistence.ts:247-431` | Low / Medium | Short trailing delay on the command-change trigger (Small) | No |
| B-13 | Pi: each `tool_execution_update` re-renders the whole tool card | `bridges/pi-bridge/src/translate.ts:457-541`; `tool-rendering.ts:95-145` | Low / High | Cache the title and arguments per call id (Small) | Known residue of earlier BR-5; its to-do was retired |
| B-14 | Codex: transcript routes build the full status and sort up to 500 journal records before the token check | `bridges/codex-bridge/src/transcript-routes.ts:72-73` | Low / High | Compare the token first (Small) | No |

### L. Background loops and external processes

The reviewer's full inventory of periodic loops found most
of them gated, keyed or demand-driven. The ones that are not:

#### L-1 Build-pipeline passes re-read bridge side routes every 1.5 s because the revision gate never engages for pipeline sessions **[re-checked]**

- **Where:** `apps/backend/src/core/http-bridge/state-revision.ts:95-104`
  (`revisionGate` returns `undefined` unless the session already has a state
  read), `http-bridge/progressive.ts:341-342` (the only caller of
  `stateReads.read`, on the client's state view),
  `build-pipeline/service-interactions.ts:74-81`,
  `build-pipeline/context.ts:95` (`BUILD_PIPELINE_PROGRESS_MS = 1_500`).
- **What happens:** every pipeline in an active phase is advanced every 1.5 s
  for the whole agent turn. Each pass lists pending interactions through
  `sideRoutes`, whose gate only engages for a session that the native
  session-state view has read. The pipeline's provider is its own instance
  and never makes that read, so every pass fetches all side routes in full:
  three GETs for Claude, two for the other HTTP bridges, plus a status
  snapshot and two store reads, 40 times a minute per active pipeline, with
  no backoff. Multi Review's consolidation step appears to repeat the pattern
  per reviewer (not traced).
- **Impact / Confidence:** Medium–High / High on the path.
- **Fix (Small–Medium):** route the pass's status read through `stateReads`,
  or let `revisionGate` issue the conditional read for a session it has not
  seen when the bridge reports revisions. Keep the 2 s approval budget; a
  bridge without revisions keeps the full read.
- **Tracked:** no.

#### L-2 An idle container tmux tab costs one `docker exec` every 2.5 s forever, viewed or not

- **Where:** `apps/backend/src/core/tmux/session-manager.ts:694-752`,
  `:900-912`; `tmux/shared.ts:40-73`.
- **What happens:** the poll loop starts for every Claude tmux session whether
  or not a client is looking. With a confirmed doorbell an idle tab still runs
  a full snapshot exec every 2.5 s (24 a minute), chosen to stay under the 3 s
  liveness age that mail presence accepts. The `docker events` follower
  already reports container death.
- **Impact / Confidence:** Medium / High on cadence, Medium on how far it can
  relax.
- **Fix (Medium):** ring the doorbell from tmux `session-closed` and
  pane-activity hooks, stretch the signalled-idle read towards the 30 s the
  Claude state poll uses, and let mail presence accept the doorbell-confirmed
  state.
- **Tracked:** no. The residue of earlier BG-2 (its 250 ms loop is fixed).

#### L-3 Backend startup awaits a serial per-environment tmux orphan sweep before the gateway opens **[re-checked]**

- **Where:** `apps/backend/src/core/index.ts:2854-2864` (awaited
  `reconcile_orphaned_tab_resources`), `:2941-2956` (awaited presence refresh
  and two drains that 2 s jobs repeat moments later),
  `tmux/commands.ts:634-650` (serial loop, one `tmux list-sessions` per
  environment; a `docker exec` for a container).
- **What happens:** the quiet-environment skip is in memory, so after a
  restart every local environment and running container is visited, in
  series, before `init()` returns and the gateway listens. The sweep has a
  one-hour grace before it reaps anything, so nothing depends on it finishing
  first.
- **Impact / Confidence:** Medium / Medium (the ordering may have an
  undocumented reason).
- **Fix (Small):** run the startup sweep in the background like the other
  maintenance steps, or leave it to the first 60 s pass; do the same for the
  presence and drain calls.
- **Tracked:** no.

#### L-4 to L-10

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| L-4 | The tmux queue drain decodes the whole prompt-queue store (native queues and attachments included) every 2 s with no pending-work gate, though a queue change already wakes it | `apps/backend/src/core/index.ts:3067-3075`; `prompt-queue-drainer.ts:240-259` | Medium–Low / High | Return a long interval when the last pass found nothing, as `pending-renames` does (Small) | Decode cost in [6020](../todo/cross-cutting/6020-prompt-queue-scans-decode-every-queue.md); the cadence is not |
| L-5 | An idle local tmux tab spawns `tmux has-session` and `tmux capture-pane` separately (about 50 spawns a minute) with no doorbell | `tmux/backend.ts:451-468`; `tmux/session-manager.ts:722-733` | Low–Medium / High | One tmux invocation for both (Small); watch the hook directories (Medium) | No |
| L-6 | Retired looped-review cleanup retries stuck entries every 60 s forever with a bridge start each time, and a deleted environment's entry is never removed | `storage/retired-features.ts:194-234`; `review/retired-looped-review-cleanup.ts:11-33` | Low / Medium | Per-entry backoff, throttled log, drop when the environment is gone (Small) | No |
| L-7 | Container PRs never use the batch reader: one login-shell `docker exec gh` per PR per poll, plus more for rollup and permissions | `commands/pr-monitor.ts:417-465`, `:528-556` | Low–Medium / High | Use the host batch reader where the host holds an entitled token; else one exec (Medium) | Partly, [0048](../todo/transcripts-and-observation/0048-recurring-work-qualification.md) task 12 |
| L-8 | Mail presence rebuilds full mailbox descriptors (five filter passes and a sort per mailbox) every 2 s | `agent-mail-service.ts:421-519`; `storage/agent-mail-directory.ts:768-910` | Low–Medium / High | Memoise on the store revision, or a body-free list (Small) | [6760](../todo/cross-cutting/6760-agent-mail-store-split-thresholds.md) task 3 |
| L-9 | The login file watcher runs OpenCode login renewal and two store loads every 60 s with no running container | `containers/login-file-watcher.ts:161-187` | Low / Medium | Skip with no consumer (Small) | No |
| L-10 | Two always-on 5 s sweeps (rich interactions, credentials) run their queries with nothing outstanding | `rich-interactions/service.ts:1134-1166`; `credentials/service.ts:74-119` | Low / High | Arm one timer to the earliest expiry (Small) | No |

### R. Renderer state and shell re-renders

Context for this area and the next: **the React Compiler is not applied**
(U-3), and `memo` appears in only seven shell files, so a re-render at the
root runs every component down to the first hand-written boundary.

#### R-1 The root `ConnectedApp` re-renders the whole shell on every environment record change **[re-checked]**

- **Where:** `apps/web/src/App.tsx:262`, `:281`;
  `apps/web/src/hooks/useGlobalActivityMonitor.ts:11`;
  `hooks/useUnreadEnvironmentSync.ts:52`;
  `components/layout/WorkspaceContent.tsx:103`, `:182`.
- **What happens:** `ConnectedApp` calls `useNodeWorkspaceServices()` and
  `useNodeBootHydration()`. Hooks under them subscribe to
  `state.environments`, the whole array. Any field change on any environment
  gives the array a new identity and re-renders the root. Nothing between the
  root and `AppShell` is memoised, so `ActionBar` (its controller is 2,532
  lines), `AgentInfoButton`, the sidebar, the dialog host and the workspace
  all re-render down to `PaneTree`. The store does keep identity when nothing
  changed, so only real field changes trigger it.
- **Impact / Confidence:** High / High that it happens, Medium on its cost
  (not profiled).
- **Fix (Medium):** move the effect-only services into a component that
  renders `null` beside `AppShell`; where only ids are needed, select a
  shallow id list. The services must still run once for the command scope and
  keep the documented order.
- **Tracked:** no. The RPC half of earlier WEB-3 is fixed; this is the
  re-render half.

#### R-2 Sidebar: the row memo is defeated, every environment change renders it twice, and the activity sort always runs **[re-checked]**

- **Where:** `apps/web/src/components/sidebar/HierarchicalSidebar.tsx:721-757`
  (`handleSelectEnvironment` is wrapped in `useCallback` "so
  memo(EnvironmentItem) rows are not invalidated every render", with
  `allEnvironments` in its dependencies), `:828-848`, `:999-1011`;
  `apps/web/src/stores/agentActivityStore.ts:46-55`
  (`replaceActivitySnapshot` always sets two fresh objects).
- **What happens:** any environment change gives every memoised row new
  props. The activity snapshot is replaced in an effect on every environment
  change, and the sidebar subscribes to both records, so it renders a second
  time and re-sorts. The activity sort runs in project sort mode too, and a
  per-row `find` makes each render O(rows × environments). The sidebar is not
  virtualised.
- **Impact / Confidence:** High (always mounted, scales with environments) /
  High.
- **Fix (Small–Medium):** read environments through `getState()` inside the
  two handlers; return the existing state from `replaceActivitySnapshot` when
  both records are shallow-equal; sort only in activity mode; build one id
  map per render.
- **Tracked:** no.

#### R-3 Every change-projection event re-requests every mounted tool row, then re-renders all of them **[re-checked]**

- **Where:** `apps/web/src/lib/changes/subscriptions.ts:165-169`
  (`reconcileToolPresentations()` runs before the interest check),
  `:239-242` (it forces a request for every mounted tool row);
  `apps/web/src/stores/changeProjectionStore.ts:67-153`.
- **What happens:** one RPC per conversation per event (in chunks of 200 call
  ids), and an equal-revision reply still replaces each entry with a freshly
  decoded object, so each row re-renders. Sidebar rows subscribe to change
  resources per environment, so an event for any environment on the node
  triggers it.
- **Impact / Confidence:** Medium–High / High on the mechanism, Medium on the
  rate (set by how often agents edit files).
- **Fix (Medium):** reconcile only rows whose presentation references the
  event's resource key, or debounce; skip replacement on an equal revision;
  select only the hook's own projections.
- **Tracked:** no.

#### R-4 to R-12

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| R-4 | The portal store refetches every node and re-renders all 43 `useFederation()` consumers on each node change, though the event names the node and the command accepts `nodeIds` | `apps/web/src/lib/portal/portal-store.ts:116-202`; `components/federation/FederationProvider.tsx:88-109` | Medium (multi-machine only) / High | Read only the announced node; keep equal node objects; split the context (Medium) | No |
| R-5 | `useEnvironments` subscribes four action-only callers to the whole environments array | `apps/web/src/hooks/useEnvironments.ts:808-840` | Medium / High | Export an actions-only hook (Small) | No; the earlier WEB-7 class at new sites |
| R-6 | `buildPipelineStore` rebuilds both environment-id Sets on every pipeline write, re-rendering and re-sorting the sidebar per progress update | `apps/web/src/stores/buildPipelineStore.ts:72-150` | Medium while a build runs / High | Keep the previous Set when membership is equal (Small) | No |
| R-7 | `useMachineViews` recomputes the same O(environments) projection in at least five always-mounted callers | `apps/web/src/components/federation/useMachineViews.ts:100-282` | Medium / Medium | Compute once in the provider or a derived store (Medium) | No |
| R-8 | The native session activity poll is a raw 10 s interval per retained environment with no visibility gate | `apps/web/src/stores/nativeSessionActivityStore.ts:82-92` | Low–Medium / High | `startCoordinatedPoll` and one read on becoming visible (Small) | No |
| R-9 | `useNodeDockerAvailability` polls per open node while hidden and sets a new object on unchanged answers | `apps/web/src/hooks/useNodeDockerAvailability.ts:33-57` | Low / High | Coordinated poll; keep state when unchanged (Small) | No |
| R-10 | Two Kanban ticket-sync hooks poll ungated every 30 s and tear down and re-read on every board change | `apps/web/src/components/kanban/TicketSyncStrip.tsx:64-90`, `:160-176` | Low / High | Coordinated poll; debounce; compare before set (Small) | No |
| R-11 | Remaining broad subscriptions in always-mounted components: each tab scans the whole sessions Map (replaced per terminal every 30 s); `AgentInfoButton` subscribes to the active session's whole projection at streaming rate while its popover is closed | `components/pane-layout/DraggableTab.tsx:125-126`; `PaneLeafContainer.tsx:169-175`; `components/layout/AgentInfoButton.tsx:435-442`; `components/kanban/KanbanCard.tsx:226-236` | Low–Medium each / High | Select by id; select only the fields shown when closed (Small each) | No |
| R-12 | The node snapshot writer captures and stringifies the whole snapshot every 30 s per scope, hidden or not (only the write is skipped when unchanged) | `apps/web/src/lib/node-snapshots.ts:572-610` | Low / Medium | Dirty flag from store subscriptions (Small) | No |

### U. Renderer rendering and bundle

#### U-1 Derived transcript rows get a new object on every projection update

- **Where:**
  `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:863-875`,
  `:1189-1206`; `apps/web/src/lib/chat/client-only-messages.ts:351-377`
  (uncached) against `:379-399` (cached variant);
  `lib/chat/goal-messages.ts:58-86`; `lib/chat/subork-messages.ts:18-30`;
  `lib/chat/native-message-adapters.ts:1404-1516`;
  `lib/chat/native-agent-pinning.ts:492-533`;
  `lib/chat/artifact-publication-merge.ts:204-373`.
- **What happens:** the controller's `useMemo` chain reruns on every store
  write during streaming. Several stages build fresh row objects for
  unchanged source rows: peer-mail carriers are re-parsed, goal turns and
  sub-agent carriers are re-created, and rows decorated with background
  tasks, pinned agent parts or artifacts are spread. Each fresh object is a
  new `message` prop, so `memo(NativeMessage)`, `memo(MailTile)` and
  `memo(ArtifactPart)` re-render, and the per-object normalisation and
  tool-run caches miss. The cached `presentPeerMailRows` exists for exactly
  this reason but only the tmux chat tab uses it. Plain rows keep identity.
- **Impact / Confidence:** Medium–High for transcripts with mail, goals,
  sub-agents, background tasks or artifacts / High.
- **Fix (Medium):** `WeakMap` caching keyed on the source row for mail, goal
  and sub-agent rows; make the four decorating stages return the previous
  output object when the source row and decoration inputs are identical.
- **Tracked:** no.

#### U-2 The startup closure has regrown from 2.55 MB to 4.01 MB; the guard checks names, not size **[measured]**

- **Where:** `apps/web/src/startup-closure.test.ts:11-21` (eight pinned
  modules and five packages; no byte or module-count budget);
  `apps/web/vite.config.ts:19` (no `build` options);
  `apps/web/scripts/startup-closure.ts` (not referenced by any package script
  or workflow).
- **What happens:** see [Renderer bundle](#renderer-bundle). All pinned names
  are still out of the startup graph, so the guard passes while the closure
  grew 57%. The reviewer ran the guard's own graph walk against Git objects:
  at `246d6da5f` it reached 522 modules and 100 `@orkestrator/protocol/*`
  subpaths; at HEAD it reaches 743 modules and 162 subpaths, and `effect` is
  now in the startup graph (through `lib/node-scope/snapshot-store.ts`,
  `node-clients.ts`, `lifetime.ts`, `typed-invoke.ts` and the contract
  domain modules). Static chains that pull feature code into the shell:
  - `stores/index.ts` → `graphDesignerStore` → graph-designer edits, plus the
    pull-request, web-annotation and graph-run stores;
  - `hooks/index.ts` → `useVirtuosoScrollState` → the transcript scroll
    controller (73 KB of source), and `useTerminal` (55 KB);
  - `ActionBar.view.tsx` → the design, Multi Review and review launch dialogs
    and `AgentModelPicker`;
  - `AppDialogHost` → `CreateEnvironmentDialog` (114 KB) and the command
    palette;
  - `AgentInfoButton` → `lib/chat/native-message-adapters.ts` (74 KB).
- **Impact / Confidence:** Medium–High (parse and evaluate on every cold
  window load; every contract schema is constructed at module evaluation) /
  High on the regression.
- **Fix (Medium):** add a byte or module-count budget to the guard, or run
  `scripts/startup-closure.ts` against a manifest build in CI; lazy-load the
  command palette and launch dialogs; stop the two barrels pulling feature
  code into the shell; consider whether the renderer needs the Effect-based
  contract modules at first paint or only their types.
- **Tracked:** no. Earlier WEB-9 regressed in size.

#### U-3 React Compiler lint rules are enforced, but the compiler is not in the build **[re-checked]**

- **Where:** `apps/web/vite.config.ts:19`
  (`plugins: [react(), tailwindcss(), rendererSecurityPlugin()]`);
  `.oxlintrc.json:26-32`; no `babel-plugin-react-compiler` in any
  `package.json`.
- **What happens:** the repository pays the authoring cost of seven compiler
  rules as errors without automatic memoisation. Memoisation exists only
  where written by hand, which is why R-1, R-2, U-1, U-4 and U-6 need hand
  fixes. The 5,285-line `AgentNativeTab.controller.tsx`, `NativeChatShell`
  and the compose bar re-render in full per projection update.
- **Impact / Confidence:** Medium (the runtime gain from enabling it is
  unmeasured) / High that it is not applied.
- **Fix (Medium):** either enable the compiler, starting in annotation mode
  on the transcript components and measuring with the Profiler fixture the
  earlier E12 batch used, or record in `docs/development/linting.md` that the
  rules are lint-only. A Babel pass must not slow the dev server noticeably.
- **Tracked:** no.

#### U-4 to U-11

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| U-4 | Message parts are not memoised: every part of the live row re-renders per update; `ToolPart` pretty-prints its arguments while collapsed; `TextPart` splits the whole text for a line count it rarely needs | `apps/web/src/components/chat/NativeMessage.renderer.tsx:57-168`; `NativeMessage.basic-parts.tsx:457`, `:624-637` | Medium for long tool-heavy turns / Medium | `memo` on the three part components; format only when expanded (Small) | No |
| U-5 | Coordinator transcripts re-observe every mounted row and call `getBoundingClientRect` on each, on every DOM mutation while streaming | `apps/web/src/components/chat/VirtualizedMessageList.tsx:426-464` | Medium on coordinator tabs / High | Derive the visible end from the existing `rangeChanged` handler (Small) | No |
| U-6 | File tree: every node subscribes to the whole expanded-folder array and receives unstable callbacks; the tree is not windowed | `apps/web/src/components/files-panel/FileTreeNode.tsx:115-136`; `AllFilesView.tsx:423-446` | Low–Medium / High | Boolean selector as the neighbouring lines already do; `useCallback` (Small) | No |
| U-7 | About 25 full-transcript passes run in the controller on every projection update (linear each, up to 4,096 rows) | `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:842-1318` | Low–Medium / Medium | Fold adjacent passes; split settled rows from the live tail (Medium) | No |
| U-8 | Settled markdown is re-parsed each time a row scrolls back into the virtual window (the code comment puts a 9 KB block at about 10 ms) | `apps/web/src/components/chat/MessageMarkdown.tsx:344-427` | Low–Medium / Medium | A bounded parsed-markdown lane in `rich-render-cache` (Medium) | No |
| U-9 | The diff viewer re-renders every loaded line on hunk navigation; lines are not windowed | `apps/web/src/components/changes/ChangeHunksView.tsx:133-240`; `components/terminal/DiffViewerTab.tsx:889-921` | Low–Medium / Medium | `memo`; pass the active hunk only to its file (Small) | No |
| U-10 | The transcript list body runs twice per update and re-invokes item content for all mounted rows | `apps/web/src/components/chat/VirtualizedMessageList.tsx:183-196`, `:342-407` | Low / High | Read `messages` through a ref in `itemContent` (Small) | No |
| U-11 | The legacy terminal buffer save serialises the whole scrollback, then encodes it again to count bytes | `apps/web/src/components/terminal/PersistentTerminal.tsx:124-141` | Low / High | Skip the encode when `length * 3` is under the cap (Small) | No |

Bundle notes that are *not* problems: Shiki, Monaco, Tiptap, xyflow, xterm,
react-virtuoso and react-markdown are all lazy; `lucide-react` is imported by
name only; Mermaid is not a dependency. Two markdown parsers ship (`marked`
for find text, previews and Tiptap; unified for rendering), both lazy.

### G. Gateway and transport

#### G-1 Traffic relayed through a command node reaches the client uncompressed, after the leaf has paid to compress it **[re-checked]**

- **Where:** `apps/backend/src/core/nodes/node-relay.ts:45-73` (the client's
  `accept-encoding` is forwarded; `content-encoding` is dropped from the
  response with the comment "fetch has already decoded the leaf's gzip/br
  body, so the bytes relayed are identity"), `:172-199` (the decoded stream
  is piped straight to the client); `apps/backend/src/gateway-auth.ts:365-381`
  (relay paths are routed before any handler that compresses).
- **What happens:** the leaf compresses, the command node's `fetch` decodes,
  and identity bytes go to the client. This covers every relayed invoke
  response, relayed loopback-proxy response and relayed SSE frame, and the
  multiplexed leaf stream. The relay is the fallback for a client that cannot
  reach the leaf directly, so the uncompressed hop is the WAN hop for those
  clients. Per-node relayed *events* go through the gateway's own ring and
  gzip writer and are not affected.
- **Impact / Confidence:** High for relayed remote clients / High on the
  mechanism, Medium on size.
- **Fix (Medium):** compress on the command-node-to-client hop
  (`prepareCompressedBody` for buffered JSON, a gzip writer with a sync flush
  per frame for streams, within the 8-slot streaming limit), and send
  `accept-encoding: identity` to the leaf when that hop is a LAN or tailnet.
  Never forward a `content-encoding` that does not match the bytes.
- **Tracked:** no.

#### G-2 Opening one terminal rebuilds the shared terminal event stream and makes every other mounted terminal reconcile

- **Where:** `apps/web/src/lib/native/node-transport.ts:877-883`, `:941-1054`;
  `apps/web/src/hooks/useTerminal.ts:708-760`.
- **What happens:** the stream's filter is fixed in its URL, so widening it
  closes the connection and opens a new one. On open, every terminal that was
  already connected is marked desynced and runs a snapshot read plus an
  acknowledgement: one new connection plus two invokes per other mounted
  terminal. Narrowing is deferred and coalesced; widening is not. The web
  client also does not send `includeEventsExact=1`, so the gateway matches
  each terminal event by prefix scan and not by set lookup.
- **Impact / Confidence:** Medium (a hitch on every terminal open, worse on
  slow links) / High.
- **Fix (Medium):** an in-place filter update keyed by stream id, as
  `push_set_subscriptions` already does for push topics; send
  `includeEventsExact=1` (Small).
- **Tracked:** no.

#### G-3 to G-11

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| G-3 | One mail change on a leaf makes the command node re-read every project (one invoke each) and stringify the whole node summary twice | `apps/backend/src/core/nodes/node-read-model.ts:566-618`, `:668-686` | Medium / Medium on frequency | Name the project in the announcement; fingerprint per project (Medium) | No |
| G-4 | Each terminal checkpoint serialises the headless screen at least twice on the event loop (once only to measure), and repeatedly while over the target size | `apps/backend/src/core/terminals/history.ts:608-631`, `:1183-1239` | Medium / High | Remember the last depth that fitted; skip the measuring pass (Small) | Off-loop work is [8312](../todo/cross-cutting/8312-terminal-echo-under-load-follow-ups.md) task 1; this is not named |
| G-5 | Every new preview upstream connection spawns `lsof`; a Linux host without it spawns a failing `lsof` and then `ss` each time; mux tunnel streams bypass the pool | `apps/backend/src/core/previews/service-registry.ts:1316-1369`; `previews/listener-ownership.ts:247-277` | Medium / Medium | Remember that `lsof` is absent (Small); let mux streams use the pool (Medium). The ownership check itself is a documented security step | No |
| G-6 | A relayed invoke body (up to 48 MiB) is fully parsed and copied to read one field | `apps/backend/src/core/nodes/node-relay.ts:153-175` | Low–Medium / High | Bounded prefix extraction, as the multiplexer already has (Small) | No |
| G-7 | Push frames are serialised three times per flush and measured twice | `apps/backend/src/core/push/push-hub.ts:872-875`, `:967`, `:1018` | Low / High | Have the sink return the bytes written (Small) | No |
| G-8 | Event metric label normalisation runs once per client per frame | `apps/backend/src/gateway-events.ts:190` | Low / High | Resolve the key once in `emit` (Small) | No |
| G-9 | `parseSseBlock` splits, filters, maps and joins every frame | `packages/protocol/src/gateway-event-stream.ts:121-135` | Low / High | Slice the single data line (Small) | No; a sub-item of earlier GW-4 that was not taken |
| G-10 | Each PTY chunk is measured for UTF-8 length four or more times and re-creates a timer | `apps/backend/src/core/terminals/runtime.ts:952-962`; `terminals/history.ts:1147-1275` | Low / High | Compute once; `timer.refresh()` (Small) | No |
| G-11 | Relayed federation events are parsed on arrival and re-stringified for the ring | `apps/backend/src/core/nodes/node-event-relay.ts:327-328` | Low / Medium | Splice the raw payload text into the wrapper (Medium) | No |

### D. Desktop startup, toolchain, containers and CLI

The launch sequence as it stands, all in series: Electron main evaluation →
agent platform selection → toolchain check (two passes) → macOS permission
splash and probe → backend spawn → inside the backend: login shell, storage
open, about 35 `init()` steps, gateway listen → auth file and event stream →
connection initialise (remote dial if the last connection was remote) → an
unused `get_config` → partition sweeps → first window.

#### D-1 The real container start path makes about ten serial Docker calls plus a throwaway helper container that the warm-start benchmark never counts

- **Where:** `apps/backend/src/core/commands/environment.ts:1552-1608`,
  `:1824-1840`; `containers/storage.ts:264-343` (a
  `docker run --rm --network none` helper only to read marker files);
  `agent-accounts/containers.ts:485`, `:1537` (the same label read by two
  inspects); `apps/backend/tests/container-benchmarks.test.ts:107-132`.
- **What happens:** every start of an existing container awaits these in
  series; after `ready`, five independent groups (project files access,
  allowlist apply, GitHub credential, agent accounts, host port) also run in
  series, and the project-files exec runs even when nothing was staged. The
  tracked warm-start number covers only gateway to ready.
- **Impact / Confidence:** Medium / High on the mechanism, unmeasured.
- **Fix:** read the label once (Small); run the post-ready groups together
  (Small); skip the project-files exec when nothing was staged (Small); move
  the marker verify into the root entrypoint behind an image capability
  (Medium, keeping "nothing writes to a foreign or unmarked volume"); point
  the benchmark at the real path (Small).
- **Tracked:** no (0729 and 0870, both retired 2026-12-06, covered only
  the benchmarked subset; their targets are in
  [container qualification](../development/container-qualification.md#benchmarks)).

#### D-2 Every backend start blocks on a synchronous interactive login shell **[re-checked]**

- **Where:** `apps/backend/src/main.ts:95` (`fixPath()`),
  `apps/backend/src/core/fix-path.ts:39-57`
  (`execFileSync(shell, ["-ilc", …])`, 5 s timeout).
- **What happens:** before options are parsed or storage opens, the backend
  runs the user's whole shell profile and waits for it, on every desktop
  launch, standalone restart and self-update restart.
- **Impact / Confidence:** Medium (size depends entirely on the user's
  profile) / High.
- **Fix (Small–Medium):** start the shell with an asynchronous spawn at the
  same point and await it just before the first step that spawns a
  PATH-dependent child. PATH must be final before that spawn, and the
  agent-tool variables must be dropped first.
- **Tracked:** no.

#### D-3 to D-13

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| D-3 | On macOS every launch builds and loads a splash window, then probes ten directories one by one, before spawning the backend, even when every permission is granted | `apps/desktop/electron/main.ts:1461-1476`; `toolchain-bootstrap-window.ts:216-255`; `macos-permissions.ts:128-188` | Medium–Low / High | Start the probe with the toolchain check; create the splash only if the probe has not settled quickly (Small) | No |
| D-4 | The first window is not created until the whole serial chain has finished | `apps/desktop/electron/main.ts:1434` → `:1610` | Medium (perceived launch time) / High on ordering, Low on how much can overlap | Load the renderer shell while the backend starts (Large); first run the unused `get_config` and the sweeps concurrently with connection setup (Small) | No |
| D-5 | **[re-checked]** Backend start awaits a full terminal-history retention scan (up to 8,192 directories, three stats and a manifest parse each) before the gateway listens, and the first session repeats it | `apps/backend/src/core/index.ts:2538`; `terminals/history.ts:593-606` | Medium–Low / High | Do not await the startup prune; mark the root pruned when it starts (Small) | No |
| D-6 | The egress gateway's firewall boot starts only after the runtime container is fully created, though it needs nothing from it; entries load with one `ipset add` process each | `apps/backend/src/core/commands/containers.ts:583` → `:725`; `docker/firewall-domains.sh:313-378` | Medium (fresh restricted starts) / High on ordering | Start the gateway as soon as its inputs exist (Medium); one `ipset restore` (Small). The workload must never start before the firewall is applied | Symptom in 0729 (retired 2026-12-06) task 3; see [container qualification](../development/container-qualification.md#reference-host-benchmarks-at-the-base-commit-on-omarchy-hp-2026-12-06) |
| D-7 | **[re-checked]** Every container boot runs a system-wide `sync` and four version probes (`npm --version` loads npm) before it reports `ready`; the `claude` and `opencode` lines always print "installed" | `docker/entrypoint.sh:1419-1420`, `:1706-1715` | Low–Medium / High | `sync` the one file, or drop it; move the banner after `ready` (Small) | No |
| D-8 | A restricted container create or start waits on a live `api.github.com/meta` fetch (15 s abort) whenever the seed is over an hour old, though the firewall accepts a seed up to a day old | `apps/backend/src/core/git/github-ranges-cache.ts:48-54`, `:212-240` | Low–Medium / High | Return a seed under 24 h at once and refresh in the background (Small) | No |
| D-9 | **[re-checked]** The toolchain check runs two full `ensure` passes per launch, and once a week hashes every installed byte on the main thread before the backend may start | `apps/desktop/electron/toolchain-startup.ts:126-141`; `packages/toolchain/src/file-stamps.ts:38`, `:208-212` | Low normally, Medium weekly / High | One `ensure` for the whole set (Small); run the periodic full check after the window is up (Medium) | No; follow-on to earlier DK-3, which is fixed |
| D-10 | When the last active connection was a remote machine, the first window waits for it to be dialled twice, up to the 10 s hello timeout when it is down | `apps/desktop/electron/connection-manager.ts:280-287`, `:1392-1398` | Low–Medium / High | Attach the scope to the already-established connection (Small–Medium) | No |
| D-11 | The bridge "bundle" image layers ship each bridge's sources and tests, not only `dist` (about 15 MB of tracked files), so a test-only edit forces a re-pull of the most-changed layers | `docker/Dockerfile:475-479` | Low / High | Copy only `dist` (Small) | No |
| D-12 | Every CLI invocation loads Effect Schema for schemas the client never uses, through one re-export | `packages/cli/src/client/commands/build.ts:2-5`; `packages/protocol/src/build-pipeline.ts:2721` | Low / High | Import the two constants from a schema-free module (Small) | No |
| D-13 | CLI receipt pruning lists the directory on every save and, once over the cap, stats and sorts every file to remove one | `packages/cli/src/client/receipts.ts:80-152` | Low / High | Prune to a lower mark; skip pruning in `update` (Small) | No |

### V. Validation, CI and build

The project is built by many agents in parallel worktrees on shared hosts,
and every pipeline runs the full validation, so validation wall-clock is a
first-order cost.

#### V-1 One complete test run per host, on a plan capped at 8 workers with the root group on one worker **[re-checked]**

- **Where:** `scripts/test-all.ts:918` (`MAX_AGGREGATE_TEST_WORKERS = 8`),
  `:1020-1047` (`planWorkers`); `scripts/test-admission.ts:19`, `:381-390`
  (the `host:aggregate-test-suite` lock);
  `docs/development/test-wait-review.md:134-148`.
- **What happens:** `planWorkers` computes
  `root = max(1, budget − 1 − bridges − workspace × concurrency)`. With the
  budget capped at 8 that is `8 − 1 − 2 − 2×2 = 1` on any host of 8 cores or
  more, although the comment above it says "Root absorbs the remaining
  capacity" and `AGENTS.md` says larger hosts give remaining capacity to the
  root long pole. The count is fixed at spawn, so slots freed when the
  bridges and the protocol check finish are not given back. A second
  worktree's complete run queues behind the host lock, and ends incomplete
  with exit 75 after 30 minutes. The repository's own 2026-11-13 review puts
  the long poles at web about 376 s on two workers, backend about 315 s on
  four and root about 230 s on one, and says the lanes "are limited by the
  plan, not by free slots". This review host has 18 cores.
- **Impact / Confidence:** High (it bounds host-wide validation throughput)
  / Medium (the durations are three weeks old and were not re-measured).
- **Fix:** give root a default-tier allowance on larger hosts, as backend
  already has, and measure (Small); split root into DOM and node invocations
  (V-7, Medium); run the two-concurrent-runs experiment the pressure gate is
  waiting on (Medium). It must not bring back the UI-worker crashes that set
  the cap.
- **Tracked:** partly, [0030](../todo/cross-cutting/0030-test-suite-and-ci-health.md)
  task 7 and its constraint "Keep the 8-worker aggregate ceiling".

#### V-2 The CI workspace shard runs six packages serially with one worker each on a dedicated four-core runner

- **Where:** `.github/workflows/ci.yml:340-349`, `:437-444`;
  `scripts/test-all.ts:1033-1034`, `:1214-1222`.
- **What happens:** only a backend-only selection is sized for being alone on
  a host. A workspace-only selection on 4 cores keeps the shared plan
  (`--concurrency=1`, one worker), so web (1,162 test files), desktop,
  web-public, CLI, protocol and toolchain run one after another while three
  cores idle. The last recorded figure for web at one worker on that runner
  is 416 s.
- **Impact / Confidence:** Medium / High.
- **Fix (Small):** mirror the backend-only branch for a workspace-only
  selection and record shard timings.
- **Tracked:** no.

#### V-3 CI restores no Turbo or dependency cache, and one run builds the backend bundle three times

- **Where:** `.github/workflows/ci.yml` (eleven `bun install` executions;
  cache steps only for Playwright and APT at `:131-143`, `:179`, `:192`);
  `turbo.json:8-11`; `packages/cli/scripts/build.ts:51-58`.
- **What happens:** every shard starts with an empty Turbo cache. The backend
  shard builds protocol and backend; the workspace shard builds backend again
  as desktop's dependency and a third time inside the CLI bundle. The testing
  guide itself says CI still needs to restore a local cache or use remote
  caching. There were 859 first-parent commits on `main` in the last 30 days.
- **Impact / Confidence:** Medium / High on the mechanism, unmeasured in
  minutes.
- **Fix (Small–Medium):** restore and save Turbo's local cache keyed on
  `bun.lock` plus a rolling suffix, and cache Bun's install cache. Test tasks
  stay uncached.
- **Tracked:** no.

#### V-4 to V-11

| ID | Finding | Where | Impact / Confidence | Fix (size) | Tracked |
| --- | --- | --- | --- | --- | --- |
| V-4 | Six of eleven CI jobs are narrow-purpose (worker context and two parity jobs, Windows hook qualification, two mobile-shell browser jobs) and run on every change, documentation-only ones included | `.github/workflows/ci.yml:3-9`, `:21-214`, `:303-324` | Medium / Medium | A first "changes" job with path flags, keeping the `test` gate always reporting (Medium) | No |
| V-5 | Every Pi or Cursor bridge build re-copies its vendored `node_modules` (188 MB and 41 MB here) and Turbo stores the whole `dist` as the artifact | `bridges/pi-bridge/package.json:8`; `bridges/pi-bridge/scripts/vendor.ts:104-112`; `turbo.json:8-11` | Medium (disk churn against a 10 GB, 7-day cache) / High | Make vendoring its own Turbo task keyed on manifests and lockfile (Medium) | No |
| V-6 | Build cache keys include test files, so a test-only edit rebuilds bundle-only packages, and a protocol test edit can miss every build cache | `turbo.json:8-17`; `packages/cli/turbo.json:5-31` | Medium / Medium (no Turbo dry run was made) | Exclude tests from bundle-only build inputs, after V-9 (Small) | No |
| V-7 | The root test group loads the DOM preload for every file, though by a text heuristic 213 of its 340 files show no renderer signal; it is the one-worker lane of V-1 | `bunfig.toml:9-10`; `tests/setup.ts:55-67` | Low–Medium / Low | A second root invocation with the node preload, after measuring (Medium) | No |
| V-8 | `test:files` and `test:changed` rebuild the CLI outside Turbo right after Turbo built it | `scripts/test-files.ts:523-525`, `:612` | Low–Medium / High | Call the cached Turbo build (Small) | No |
| V-9 | The same projects are typechecked more than once per validation (`build` re-runs `bun check` for four packages), and three root-level checks are never cached | `mise.toml:463-470`; `apps/web/package.json:7` | Low (seconds; see [Static checks](#static-checks)) / High | Make `build` depend on `typecheck`; move the root checks into a cached task (Small) | No |
| V-10 | Every test file repeats three temp-directory sweeps that are needed once per run | `tests/isolate-git-config.ts`; `tests/private-tmpdir.ts:50-74`; `tests/temp-sweep.ts:76-91` | Low / Medium | Sweep once per runner (Small) | No |
| V-11 | Workspace setup builds the five bridges as five serial Turbo invocations | `mise.toml:211-221` | Low / High | One Turbo call, as `dev:test` already does (Small) | No |

Repository shape that slows edit loops: about 40 non-test source files are at or
above the 2,000-line guideline in `AGENTS.md`. The largest are
`apps/backend/src/core/review/service.ts` (6,246 lines),
`apps/web/src/components/native-agent/AgentNativeTab.controller.tsx` (5,285),
`apps/backend/src/core/index.ts` (3,885),
`apps/web/src/hooks/useNativeAgentSession.ts` (3,834) and
`packages/protocol/src/native-agent.ts` (3,483). Eleven test files exceed 5,000
lines; `apps/web/src/components/layout/ActionBar.test.tsx` has 9,232.

### M. Measurement tooling

#### M-1 `mise run efficiency:baseline` exits 1 on the current tree **[measured]**

- **Where:** `scripts/efficiency/workloads-storage.ts:38-44` (`withTempDir`
  removes the directory in `finally`), `:122`, `:135`
  (`new StorageService(dataDir)` twice per case, never closed);
  `scripts/efficiency/workloads-supervision.ts:23-27`, `:595`;
  `apps/backend/src/core/storage/checkpointer.ts:313-317`, `:353-357`.
- **What happens:** both runs in this review wrote all 15 workloads and then
  exited 1, the second with 161 `SQLiteError: disk I/O error` traces. The
  workloads open a `StorageService` in a temporary directory and remove the
  directory without calling `close()`. The background WAL checkpointer
  (added 2026-11-20, #2500) then fails on the missing file, and its
  `onFailure` handler runs `PRAGMA wal_autocheckpoint` on the orphaned
  handle, which throws out of the worker message callback. The cause is read
  from the stack traces and the code; no fix was tried.
- **Impact / Confidence:** Low for the product, but the harness is the gate
  for structural efficiency changes and `--fail-on-change` cannot be trusted
  while the process exits 1 for another reason / High that it exits 1, Medium
  on the cause.
- **Fix (Small):** close each `StorageService` before `withTempDir` removes
  its directory. Separately, `SharedCheckpointer.onFailure` should not let
  `setThreshold` throw from a message handler: in the backend an uncaught
  exception there is fatal, where the intent of the handler is to degrade to
  inline checkpoints.
- **Tracked:** no.

## Status of the earlier findings

Every reviewer checked its section of the 2026-10-27 report against the
current code. Nothing was found reverted. The residues:

| Earlier finding | Recorded | State now |
| --- | --- | --- |
| ST-10 whole-store load-and-save | Done | Not fixed for pane layouts, the site it cited (S-4) |
| WEB-9 startup bundle | Done, 2.55 MB | Regressed to 4.01 MB; the named-module guard still passes (U-2) |
| WEB-3 hydration on environments change | Done | The RPC storm is gone; the whole-array subscription still re-renders the root (R-1) |
| WEB-7 broad subscriptions | Done | The same class at new call sites (R-5, R-11) |
| WEB-18 visibility-gated polling | Done | Three newer polls do not use the coordinated poll (R-8 to R-10) |
| TX-2 unlimited read after control change | Done | Bounded now, but still read twice per change (T-3) |
| TX-5 state hash | Open | The bridge hop was built; the backend still hashes the whole view per read (T-5) |
| BR-1 ACP persistence | Done | Usage updates bypass the 1 s streaming path (B-4) |
| BR-5 Pi tool card | Done with a noted residue | The residue remains and its to-do was retired (B-13) |
| BR-6 bounded text appends | Done | Two newer ACP chunk kinds do not use the appender (B-8) |
| BR-7 Codex running tool cards | Done | Fixed for tool cards; sub-agent cards have the same flaw (B-3) |
| BG-2 tmux tab loop | Done | The 250 ms loop is fixed; an idle tab still execs every 2.5 s (L-2) |
| BG-6 PR monitor batching | Done | Containers are excluded from the batch reader (L-7) |
| GW-4 SSE decoder | Done | The decoder is incremental; the per-frame split was not taken (G-9) |
| DK-1, DK-2 local desktop transport | Partly done | Now the default; retiring the relay is [4501](../todo/cross-cutting/4501-local-window-transport-default.md) task 3 |
| DK-3 toolchain hashing | Done | Fixed; a double pass and a weekly blocking full check remain (D-9) |
| DK-10 second Claude binary | Open | Now closed: the platform binaries are dropped in the build stage |

Several to-dos the outcome record pointed at no longer exist (0052, 1202,
5560, 6160, 6680, 6780 among them). Where a residue above was tracked only
there, it is now untracked.

## Already done well

Checked during this review and found efficient:

- **Transcripts.** Unchanged reads visit no message (measured). A changed
  read serialises one row (measured). Row reuse, per-row JSON and fingerprint
  memos, the delta base ring, joined reads, the 750 ms observer share and the
  content-free bridge observation stream all hold.
- **Activity sweep.** One or two batch requests for 100 sessions (measured),
  shared snapshots, a due-group skip and cached providers.
- **Storage.** Every statement goes through a cached query. Keyed row reads,
  owner-scoped reads, revision-validated row caches and frozen snapshots for
  background readers are in place. Ledger pruning and retention are paged and
  yield.
- **Recurring work.** The Claude state poll drops to a 30 s safety read once
  its signal is confirmed; the container state cache, usage sampler, git
  fetch scheduler, scheduled jobs, MCP management, goal and sub-agent sweeps
  and account auto-switch are all demand- or state-gated. One `docker events`
  follower replaces failed-exec detection.
- **Gateway.** `emit` serialises once and shares one buffer across clients;
  the replay ring pre-checks its budget; SSE gzip is on by default with a
  flush per frame; the SSE decoder is incremental; the preview upstream pool
  and mux tunnel are bounded with credit windows.
- **Bridges.** The Claude transcript token is O(1) and no message work runs
  before the token check; stream deltas are buffered and joined once per
  flush; the shared transcript summary memoises per-part digests; Pi
  observation frames are coalesced; ACP streaming persistence is limited to
  one write a second.
- **Renderer.** The transcript is virtualised with stable components; code
  highlighting runs in a worker; streaming markdown is incremental; find
  indexing runs only while find is open; hidden terminal writes are sliced
  through idle callbacks; the heavy editors and renderers are all lazy.
- **Validation.** Format, lint, guards and typecheck are single native passes
  (seconds, measured). The guard stage runs once. Worker counts travel
  outside the Turbo hash. The slow tier is on demand. CI cancels superseded
  runs and path-filters the heavy workflows. Docker builds use per-architecture
  layer caches.

## Suggested roadmap

The findings are broken into 18 work items in
[`plans/efficiency/`](../../plans/efficiency/0000-index.md). That board is the
live plan: it holds each item's status, dependencies, checklist and
decisions, and maps every finding to exactly one item (V-1 to two). Related
fixes share an item, since every pipeline pays the full validation.

### Phase 1: small, local, high value

| Item | Findings |
| --- | --- |
| [1001](../../plans/efficiency/1001-backend-event-loop-stalls.md) Backend event-loop stalls | S-1, S-11, S-12, S-13, L-3, L-10, D-5 |
| [1002](../../plans/efficiency/1002-backend-process-spawns-and-idle-sweeps.md) Backend process spawns and idle loops | S-6, S-9, S-14, S-15, L-6, L-9, G-5 |
| [1003](../../plans/efficiency/1003-bridges-small-fixes.md) Bridges, small fixes | B-3, B-4, B-5, B-8, B-9, B-10, B-12, B-13, B-14 |
| [1004](../../plans/efficiency/1004-shell-rerenders-and-polls.md) Shell re-renders and polls | R-1, R-2, R-5, R-6, R-8 to R-12, U-4, U-6, U-9, U-10 |
| [1005](../../plans/efficiency/1005-validation-plan-and-tooling.md) Validation plan and tooling | V-1 (root allowance), V-2, V-8 to V-11, M-1 |

### Phase 2: medium projects

| Item | Findings |
| --- | --- |
| [2001](../../plans/efficiency/2001-row-level-store-writes.md) Row-level store writes | S-2, S-3, S-4, S-10, L-4, L-8 |
| [2002](../../plans/efficiency/2002-container-read-and-start-path.md) Container read and start path | T-1, T-3, T-4, D-1, D-6, D-7, D-8, D-11 |
| [2003](../../plans/efficiency/2003-startup-bundle-and-cli-load.md) Startup bundle and CLI load | U-2, D-12, D-13 |
| [2004](../../plans/efficiency/2004-transcript-row-identity.md) Transcript row identity | U-1, U-5, U-7, U-8, R-3 |
| [2005](../../plans/efficiency/2005-pipeline-and-observer-reads.md) Pipeline and observer reads | L-1, T-2, T-5 to T-9 |
| [2006](../../plans/efficiency/2006-bridge-write-paths.md) Bridge write paths | B-1, B-2, B-6, B-7, B-11 |
| [2007](../../plans/efficiency/2007-ci-caches-and-job-gating.md) CI caches and job gating | V-3, V-4, V-5, V-6 |
| [2008](../../plans/efficiency/2008-gateway-and-terminal-per-frame-work.md) Gateway and terminal per-frame work | G-2, G-4, G-7 to G-10, U-11 |
| [2009](../../plans/efficiency/2009-multi-machine-relay-and-projections.md) Multi-machine relay and projections | G-1, G-3, G-6, G-11, R-4, R-7 |

### Phase 3: structural, measure first

| Item | Findings |
| --- | --- |
| [3001](../../plans/efficiency/3001-launch-path.md) Launch path | D-2, D-3, D-4, D-9, D-10 |
| [3002](../../plans/efficiency/3002-react-compiler-decision.md) React Compiler decision | U-3 |
| [3003](../../plans/efficiency/3003-idle-tabs-container-prs-and-scope-scans.md) Idle tabs, container PRs and scope scans | L-2, L-5, L-7, S-5, S-7, S-8 |
| [3004](../../plans/efficiency/3004-test-concurrency.md) Test concurrency | V-1 (pressure gate), V-7 |

## Measuring before changing

The maintainer's 2026-11-01 policy
([efficiency-harness.md](../development/efficiency-harness.md#rules-for-efficiency-changes))
stands: a small fix whose mechanism is plain ships without a measurement; a
structural change gets a baseline first. Instruments, and what each can show
for this report:

| Instrument | Covers | Gaps found by this review |
| --- | --- | --- |
| `mise run efficiency:baseline` | Transcript, projection, display-tail, sweep, tree-cache and checkpoint counters | Exits 1 (M-1). No workload for container connection resolution (T-1), OpenCode requests (T-2), Kanban or pane-layout writes (S-2, S-4), capture walks (S-1) or pipeline side routes (L-1) |
| `apps/backend/scripts/recurring-baseline.ts` | Physical work per idle minute by owner | Does not drive the tmux tab loop (L-2, L-5) or build-pipeline passes (L-1); native sweeps are modelled from cadence only |
| `scripts/efficiency/ledger-scale.ts` | Event-loop stalls of the ledger at production size | 8 turns of 4 edits per conversation, so it cannot reach S-5; no large-worktree capture (S-1) |
| `apps/web/scripts/startup-closure.ts` | Startup closure from a manifest build | Not wired into any script or workflow (U-2) |
| `apps/backend/tests/container-benchmarks.test.ts` | Gateway to ready | Excludes most of the real start path (D-1) |
| None | Desktop launch time, renderer commit counts, CI minutes | No instrument exists for D-2 to D-5, R-1, U-1 or V-3 |

Two cheap additions would cover the top of the list: a 2 ms timer-lateness
probe around a warm capture of a large fixture worktree (S-1), and a
spawn-count seam on container connection resolution (T-1).

## Invariants every fix must keep

From `AGENTS.md` and the earlier report, restated because several fixes above
touch them:

- Live events stay incremental over authoritative snapshots, and a missed
  event stays detectable.
- Every new cache, ring and buffer has both a byte bound and a count bound.
- Unmounting a view is not cancelling its work.
- Bridge stream callbacks never await (Codex stdout loop, Cursor interaction
  updates, Pi session events).
- Approval timeouts and disconnects deny; pipeline approvals keep their 2 s
  budget (L-1).
- Never hold a SQLite transaction across an `await`; one kind of writer per
  store (S-2, S-4).
- A cached bridge connection must notice a replaced bridge (T-1).
- Polling a tab-facing bridge route from a background loop is forbidden;
  `/activity` and the batch route exist for that (L-1's fix must use the
  conditional state read, not `/session/:id`).
- The firewall is applied before a restricted workload starts (D-6).
- Metrics and logs stay content-free.

## Not covered

Parts of each area the reviewers did not reach, so the absence of a finding
there is not evidence of efficiency:

- **Backend:** Multi Review pass internals (`review/service.ts`), the
  graph-run supervisor, `agent-branch-*`, feature planning, the coordinator
  service, `control-mcp/`, the self-improvement loop, the previews target
  resolver, most of `nodes/` beyond the relay and read model, session titles,
  goal verification, turn and dispatch recovery, most of
  `transcript-artifacts/`.
- **Storage:** `storage/projects.ts` beyond reads, drafts, native deliveries,
  backups, record upgrades and migrations, usage history; change-tracking
  restore and hunk staging.
- **Bridges:** most of the Pi bridge's persistence and session code; Claude
  routes other than session, activity, transcript and events; the Codex
  sub-agent transcript parts and title index.
- **Renderer:** most of `components/settings/`, `build-pipeline/`,
  `tickets/`, `pull-requests/`, `design/`, `flow-graph/`, `graph-run/`, the
  graph-designer canvas, the markdown editor, `contexts/`, `lib/push/`,
  `lib/backend/` and the internals of `useNativeAgentSession.ts`.
- **Desktop:** auto-update, the artifact host, the browser preview manager
  and capture, the SSH adapter and tunnel files.
- **Docker:** `runtime-env.sh`, `orkestrator-apt-install.sh`,
  `update-firewall.sh`, container replacement copy steps in detail.
- **Build:** release scripts, `electron-builder` configs, the publish and
  smoke workflows, the iOS path.
- **Whole areas:** `apps/web-public/` and the iOS application.

Nothing was profiled in a running app: there are no renderer commit counts,
no launch timings, no live bridge traces and no real-store sizes in this
report. No paid provider call was made and no production data directory was
read.

## Unverified leads

Suspicious but not confirmed. Each needs a trace before it becomes a finding.

**Backend and storage**

- `apps/backend/src/core/index.ts:2461-2956`: `init()` awaits about 35 steps
  in series; apart from D-5 and L-3 it is not established which are slow or
  safe to defer.
- `apps/backend/src/core/commands/container-exec.ts:22`: every recurring
  `dockerExec` uses a login shell (`bash -lc`); profile cost per exec is
  unmeasured.
- `apps/backend/src/core/storage/stores.ts:421-451`: `hasLegacyJsonStore`
  does a `readdirSync` on every sensitive save while a legacy archive exists.
- `apps/backend/src/core/storage/reviews.ts:200-250`: Multi Review workflow
  and worker lists parse the whole `multi-reviews` store, which has no owner
  index; the latter runs in every mailbox sync.
- `apps/backend/src/core/project-git-service.ts:486-535`: about eight git
  processes per project status probe, every 60 s per open coordinator panel.
- `apps/backend/src/core/graph-run-transcripts.ts:80-124`: a whole-transcript
  read, fingerprint and commit every 15 s while a slot changes.
- `apps/backend/src/core/change-tracking/projection-service.ts:159-204`: the
  `revisions` map gains an entry per resource key and `forget` clears only
  `freshness`; a possible slow leak.
- `apps/backend/src/gateway-proxy.ts:84-104`, `:628-709`: static fallback
  compression still runs before a date-only `If-Modified-Since` 304; its
  to-do (6160) no longer exists.
- `apps/backend/src/core/build-pipeline/review-fanout.ts:1427-1445`: the
  consolidation step appears to repeat L-1 per reviewer.

**Bridges**

- Gzip on loopback: the backend sends `Accept-Encoding: gzip` to `127.0.0.1`
  (`apps/backend/src/core/http-bridge/transport.ts:462`) and every bridge
  compresses larger replies (ACP at level 6). Whether any bridge connection
  is ever non-loopback was not confirmed.
- Codex: the live probe head-reads the parent and each child rollout every
  2 s to resolve a path
  (`bridges/codex-bridge/src/subagent-transcript-parts.ts:110`, `:283`);
  `listModels` may rewrite the model cache file on every call.
- Cursor: `/status` on a detached session awaits the credential store before
  the `unchanged` answer; `GET /session/:id/usage` re-attaches the agent per
  call; `run.stream()` may list run events with whole-file reads.
- ACP: `/session/list` may spawn a probe child per call
  (`bridges/acp-bridge/src/acp-session.ts:185-248`).

**Renderer**

- How often an environment record changes per agent turn sets the rate for
  R-1, R-2, R-5 and R-7; it was not measured.
- `apps/web/src/components/review/MultiReviewReviewerTab.tsx:145-159`
  compares reviewer snapshots with `JSON.stringify`.
- Whether `apps/web-public/` shares or duplicates renderer chunks.
- Harness workload m shows a moved reviewer window returning the whole
  100-message window on each of 11 reads (1.23 MB); whether the reviewer tab
  can take deltas was not traced.

**Desktop, containers and build**

- Workspaces on this host sit on an external volume while Bun's install cache
  is on the system volume; with `globalStore = false` each new worktree's
  install may be a 1.6 GB copy and not clones.
- All three CI test shards download the pinned Claude and Codex binaries and
  install `bubblewrap`, `socat`, `zsh` and `fish`; which shards need them is
  not established.
- `.dockerignore` does not exclude test files under `bridges/` or
  `packages/protocol`, so a test edit may invalidate the bridge build stage.
- `docker/Dockerfile:150` extracts the whole Node tarball, headers and docs
  included.
- `output/auto-merge-preview/**` is tracked in Git (19 files, two 0.8 MB
  traces) although `output/` is otherwise scratch.
- About 74 default-tier backend test files are environment-gated and may pay
  per-file start-up only to skip.

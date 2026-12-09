---
id: 3002
title: "Urgent and deferred updates: streaming, settle parse, long lists"
phase: 3
plan: "IN-5, IN-6a, IN-6d"
status: done
depends_on: [2001, 2007]
blocked_by: ""
owner: "build pipeline (ui-performance 3002)"
branch: "ui-performance-d04aad772082-r1"
pr: "#2710"
updated: 2026-12-08
---

# 3002 · Urgent and deferred updates: streaming, settle parse, long lists

- **Report:** [IN. Typing, resizing and streaming](../../docs/reports/2026-12-07-ui-responsiveness.md#in-typing-resizing-and-streaming)
- **Depends on:** [2001](2001-composer.md) (it removes the largest known cost first), [2007](2007-interaction-timing-harness.md) (the measurement)
- **Blocks:** nothing
- **Parallel with:** 3001, 3003
- **Size:** M
- **Area:** `apps/web/src/stores/nativeAgentProjectionStore.ts`, `components/chat`, `lib/chat/rich-markdown`, and the lists named below. Read [`docs/architecture/transcript-scroll.md`](../../docs/architecture/transcript-scroll.md) before touching the transcript list.

## Goal

A keystroke or a click is never queued behind a stream update. This item
starts with a measurement and may end there: each box is done only if the
figures show the cost is still present after item 2001.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| IN-5 | The renderer has no `startTransition`, one `useDeferredValue` and no `content-visibility`. Stream frames arrive at most every 150 ms or 500 ms and each is a synchronous commit. The repository's own figure, taken on 2026-11-20 before efficiency item 2004, is about +40 ms at the 95th percentile on terminal echo and about a second of long tasks per run with a streaming agent visible. | `apps/backend/src/core/push/native-session-push-topic.ts:40`, `:56-63`; `docs/development/terminal-latency.md:314-320`; `apps/web/src/components/layout/OpenFileSearchDialog.tsx:45` | re-checked (the doc figure and the counts); traced (frame cadence) | Medium |
| IN-6a | When a streamed answer settles, the whole part (up to 32,000 characters) is parsed again and the incremental cache is reset. `live` drops after 1.5 s without an append, so a pause mid-answer pays the full parse and then a cold incremental rebuild. | `apps/web/src/components/chat/MessageMarkdown.tsx:348`, `:426-428`, `:450-453`; `apps/web/src/lib/chat/rich-markdown/streaming-text.ts:19`, `:92-101`; `packages/protocol/src/rich-content-policy.ts:21` | traced | Low–Medium |
| IN-6d | Lists that are not windowed and whose rows are not memoised: Kanban columns, the changes list, the resume-sessions dialog, the model picker. | `apps/web/src/components/kanban/KanbanBoard.tsx:150`; `components/kanban/KanbanCard.tsx:203`; `components/files-panel/ChangesView.tsx:128`, `:179`; `components/chat/NativeResumeSessionDialog.tsx:285`; `components/chat/AgentModelPicker.tsx:514`, `:591` | traced | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes. Done 2026-12-08 (Notes, "Drift").
- [x] **Measure first.** After item 2001 has merged, re-run the terminal-latency browser harness's "agent visible" case and item 2007's "type beside a streaming turn" case. Record the echo percentiles and the long-task total. The 2026-11-20 figure predates efficiency item 2004 and item 2001, so it may no longer hold. Done 2026-12-08 (Notes, "Before").
- [x] **Decide.** If the long tasks are gone (state the threshold used), strike IN-5's boxes with the figures and stop there for IN-5. Done 2026-12-08: IN-5 is struck (Notes, "Decision").
- [x] **IN-5.** Record what [efficiency item 3002](../efficiency/3002-react-compiler-decision.md) decided about the React Compiler; if it is applied, measure with it on before adding hand-written scheduling. Done 2026-12-08: the compiler is not applied; its seven rules are lint-only (efficiency 3002, Decision 1), so there was nothing to measure with it on.
- ~~**IN-5.** Mark the projection's commit as a transition so input events interrupt it. Check what this does to the transcript's scroll-follow, which expects rows and scroll position to commit together.~~ Struck 2026-12-08: under the threshold in Notes ("Decision"), and where long tasks did appear they were inside one component's render, which a transition cannot interrupt.
- ~~**IN-5.** Try `content-visibility: auto` with a size hint on settled transcript rows and record whether the virtual list's measurements still hold. Drop it if they do not.~~ Struck 2026-12-08: the profiles put the streaming cost in script (the Markdown parse), not style, layout or paint, so skipping settled rows' rendering has nothing to save (Notes, "Decision").
- ~~**IN-6a.** Profile the settle parse on a long answer. If it is a visible hitch, keep the incremental cache across a pause shorter than the settle, and run the final full parse in an idle callback with a deadline.~~ Struck 2026-12-08: profiled; at the 32,000-character cap the settle commit took 28 ms and the cold resume after it 36 ms, both under a 50 ms long task (Notes, "IN-6a profile").
- [x] **IN-6d.** Memoise the row components of the four lists. Window a list only if a realistic count (state it) makes its render a long task in the harness. Done 2026-12-08: rows memoised; no list windowed (Notes, "IN-6d").

## Tests

- ~~With a stream in progress, a keystroke's handler runs before the pending stream commit (a scheduling test with fake timers, or the harness figure).~~ Struck 2026-12-08 with IN-5: no scheduling change was made. The harness figure is in Notes: typing beside a streaming turn p95 16.6 ms before, 16.7 ms after.
- ~~The transcript still follows the bottom during a stream and still stops following when the user scrolls up.~~ Not applicable since 2026-12-08: IN-5 is struck, and no transcript, projection or scroll code changed. The existing transcript-scroll tests still own this.
- ~~A settled answer's rendered output is identical to today's for the existing markdown fixtures.~~ Not applicable since 2026-12-08: IN-6a is struck and the Markdown code is unchanged.
- ~~A pause mid-answer does not reset the incremental parse.~~ Struck 2026-12-08 with IN-6a.
- [x] Changing one Kanban card re-renders that card only (`KanbanBoard.render-count.test.tsx`; the changes list, resume dialog and model picker have the same test beside them).
- [x] The owning tests of every changed component still pass.

## Invariants to keep

- The final full parse of a settled answer still happens. It is the correctness step; only its timing may move.
- Invariant 3: the projection in the store is still the authoritative snapshot's content. A transition delays painting; it must not drop or reorder an update.
- Transcript scroll behaviour as documented in `transcript-scroll.md`.
- A transcript row is still one model response (invariant 14); nothing here changes row boundaries.
- No visual change is intended. If any pixel changes, show before and after images.

## Decisions

1. **IN-5, how to keep input ahead of stream commits.**
   - A transition around the projection commit (recommended, if the measurement shows the need): React's own mechanism, a small change.
   - Throttle stream commits further: simple. Con: slows the visible stream for everyone to protect input.
   - Nothing: correct if item 2001 already removed the long tasks.
2. **IN-6d, memoise or window.**
   - Memoise rows; window only on evidence (recommended): windowing costs keyboard navigation, find-in-page and drag behaviour in these lists.
   - Window all four: bounded render cost. Con: the costs above, for lists that are usually short.

## Done when

- [x] The before and after figures for the two harness cases are recorded in Notes, with a statement of which boxes the figures justified and which were struck.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. The harness
runs use a loopback model on an isolated `dev:test` profile. Review
preparation runs `mise run test`.

## Notes

All figures below were taken on 2026-12-08 on one Mac (Apple M5 Pro, 18
cores, 64 GiB, macOS), headless Chromium and the `dev:test` Vite renderer,
against `main` at `8bbb014b2` (after 2001, #2705) and this branch's
implementation commit `6e21acf34`. The host was shared with other agent
sessions: the one-minute load average ran from 6 to 22 during the runs, and
each run records its own. Every profile was a credential-free `dev:test
--fixture --no-agent-credentials --no-host-seed --headless --agent-platforms
claude` with `ORKESTRATOR_HOST_REACHABILITY_CHECK=off` and the loopback model;
each was stopped and reset afterwards. No paid call was made.

### Drift (cited sites on `8bbb014b2`)

- `native-session-push-topic.ts`: `:40` still holds the 500 ms responsive
  cadence; the bridge wake floor cited as `:56-63` is now the single line
  `:63` (`PUSH_KEY_THROTTLE_MS`, 150 ms).
- `terminal-latency.md:314-320`: unchanged.
- Hooks: still no `startTransition` and no `content-visibility` in
  `apps/web/src`. There are now two `useDeferredValue` calls, not one:
  `OpenFileSearchDialog.tsx:45` and `AgentChatFind.tsx:210`.
- `MessageMarkdown.tsx`: the cited lines moved to `:399` (component), `:427`
  (the reset when `live` drops) and `:451` (the settled parse).
  `streaming-text.ts:19` (`STREAMING_IDLE_MS`) is unchanged; the commit that
  drops `live` is now `:90-101`. `rich-content-policy.ts:21` is unchanged.
- Lists: `KanbanBoard.tsx:191` (was `:150`), `KanbanCard.tsx:232` (was
  `:203`), `ChangesView.tsx:130` and `:181` (were `:128`, `:179`);
  `NativeResumeSessionDialog.tsx:285` and `AgentModelPicker.tsx:514`, `:591`
  are unchanged.
- #2703 and #2706 changed transcript scrolling; nothing here touches it.
  React Compiler: not applied, its rules are lint-only (efficiency 3002,
  #2682).

### Before

Terminal echo, agent-visible and idle, three rounds of 200 keys at the busy
load (three build and two tool terminals, four streaming agents), medians of
the per-round figures, ms:

| Run | Variant | p50 | p95 | p99 | Long tasks per run, ms |
| --- | --- | ---: | ---: | ---: | ---: |
| `8bbb014b2`, load 12 → 7 | idle | 26.0 | 33.6 | 34.7 | 0 |
| | agent-visible | 27.4 | 46.5 | 64.8 | 0 |

No key timed out; every round's agents streamed throughout; the longest frame
gap in the agent-visible cells was 33.4 ms. The 2026-11-20 figure was 81.6 /
97.4 ms with 1,165 ms of long tasks.

Interaction timing (`mise run timing:interactions`, five runs,
`2026-12-08T09-46-07-586Z-normal-2941a597.json`, load 9.9 → 7.5), typing
20 keys per run, percentiles over the 100 samples, ms:

| Case | p50 | p95 | p99 | max |
| --- | ---: | ---: | ---: | ---: |
| Type in the composer, idle | 3.3 | 16.7 | 26.8 | 48.9 |
| Type in the composer beside a streaming turn | 15.1 | 16.6 | 17.0 | 20.1 |

The agent streamed through every batch. Event Timing entries for this run
show at most 5.1 ms of input delay. The matched long-task measurement is
recorded below.

### Decision

Threshold: IN-5 is needed if, in the before figures, (a) the agent-visible
echo case records long tasks (a median above 0 ms per run), or (b) its p95
echo exceeds the idle p95 by more than one 60 Hz frame (16.7 ms), or (c)
typing beside a streaming turn has a p95 more than one frame above idle
typing. Before: (a) 0 ms, (b) +12.9 ms, (c) −0.1 ms. IN-5 is struck.

Two further pairs confirm the long tasks are not gone under every condition,
and show why a transition would not remove them:

- **Paired runs on one profile** (the two builds back to back), agent-visible
  medians: base then branch, p95 61.0 / 72.4 ms, long tasks 0 / 369 ms (load
  15–23); branch then base on a fresh profile, p95 75.1 / 46.4 ms, long tasks
  912 / 0 ms (load 20, falling to 7 during the base run). Idle stayed at
  33.4–34.4 ms p95 with no long tasks in every run.
- **CPU profiles** of the measured page (one agent-visible round each,
  `ORKESTRATOR_AGENT_TEST_ECHO_CPU_PROFILE=1`) on both builds: long tasks in
  both (1,155 ms base, 2,602 ms branch), and the same hot spot in both:
  `MessageMarkdown` → `IncrementalMarkdownCache.render` at 4.8 s (base) and
  5.1 s (branch) of a 21–22 s page profile. The loopback answer is one
  1,600-item list with no blank lines, so the incremental parser finds no safe
  boundary and re-parses the whole answer, up to the 32,000-character cap, on
  every commit. The modules this item changed recorded under 10 ms in either
  profile, and `AgentModelPicker` 96 ms (base) and 105 ms (branch).

The branch runs had long tasks in each pair while the base runs did not, but
with the profiler on both builds did, the changed code is not on the
streaming path (its rows mount only in an open menu or dialog), and the
profiles agree. This is recorded as measured rather than explained away; a
re-run on an idle host would settle it.

A transition would not fix this cost in any case: it is one component's
synchronous render, and React yields only between components. The fix
belongs in the incremental parser (bounded tails for a long tight list),
which is outside this item: Kanban ticket "Streaming Markdown re-parses a
long list on every commit (no safe boundary)". `content-visibility` is struck
for the same reason: the cost is script, not style, layout or paint.

### IN-6a profile

A Bun test with happy-dom drove the real `MessageMarkdown` and pipeline over
a synthetic answer (headings, paragraphs, lists, a code fence and a table
per section), on the same host; it was not committed. Medians, ms:

| Answer | Full pipeline | Cold incremental | Warm tail | Settle commit (`live` → false) | Resume after settle | Warm live commit |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 8,000 chars | 8.3 | 9.3 | 0.4 | 12.1 | 15.5 | 1.4 |
| 16,000 chars | 12.3 | 13.0 | 0.3 | 17.6 | 20.2 | 1.0 |
| 32,000 chars (the cap) | 28.6 | 32.9 | 0.3 | 28.2 | 35.7 | 1.9 |

The settle and the cold resume each stay under a 50 ms long task even at the
cap, and each happens once per pause, so IN-6a is struck. A slower host
could cross 50 ms at the cap; the follow-up ticket above is the larger cost.

### IN-6d

The rows of the four lists are memoised:
`KanbanCard`, `ChangeFileRowItem` and `ChangedFileItem`, and new
`ResumeSessionRow` (`NativeResumeSessionRow.tsx`) and `ModelRow` /
`SortableModelRow` (`AgentModelPickerRows.tsx`), moved out of their lists so
their render counts can be tested. A board read, a change-rows page, a
status poll and a session list all deliver every row as a fresh object, so
`lib/row-props-equal.ts` compares each row's data prop structurally
(`deepEqualJson`, bounded) and its other props by reference. The lists pass
stable handlers (`useCallback`, or `hooks/useStableCallback.ts` where a
handler reads changing state such as the projection revision). A
render-count test beside each list checks that one changed row re-renders
alone; each fails with the comparison disabled.

No list is windowed. Realistic counts are a few dozen cards per Kanban
column, up to one page of change rows, tens of resumable sessions and tens
of models per platform. In the timing harness the board opened in 26.5–29.8
ms at the median and the files panel in 87 ms, neither a long task; nothing
here measured a list render as one.

The resume-session age label subscribes to the shared minute clock while
the row body stays memoised. Fresh non-JSON objects compare by identity.
The sortable favourites keep the same ordered IDs and sensor options
across catalogue refreshes, so drag context updates only when needed.

### After

Terminal echo on `6e21acf34` (separate profile restart, load 8.7 → 14.4):

| Variant | p50 | p95 | p99 | Long tasks per run, ms |
| --- | ---: | ---: | ---: | ---: |
| idle | 26.0 | 33.7 | 34.6 | 0 |
| agent-visible | 29.0 | 66.4 | 79.5 | 150 |

See "Decision" for the paired runs and profiles that bear on the
agent-visible difference.

Interaction timing on `6e21acf34`
(`2026-12-08T09-49-45-856Z-normal-733e27ed.json`, clean tree, load 14.5 →
10.1):

| Case | p50 | p95 | p99 | max |
| --- | ---: | ---: | ---: | ---: |
| Type in the composer, idle | 5.3 | 16.2 | 20.0 | 20.2 |
| Type in the composer beside a streaming turn | 15.0 | 16.7 | 19.2 | 19.4 |

### Streaming typing long tasks

On 2026-12-08, the same headless Chromium harness repeated five batches
of 20 keys on each pinned revision. Both checkouts had only the same
measurement patch, which adds a browser Long Task Timing observer around
the typing batch. Every batch had visible stream progress and completed
without errors. Task counts and durations below are from those same
batches.

| Revision | One-minute load, start → end | Typing p95, ms | Long tasks across five batches | Total long-task duration, ms |
| --- | ---: | ---: | ---: | ---: |
| Baseline `8bbb014b2` | 17.3 → 14.1 | 17.1 | 0 | 0 |
| Implementation `6e21acf34` | 13.9 → 10.6 | 17.1 | 0 | 0 |

Reports in `output/interaction-timing/` are
`2026-12-08T11-12-26-670Z-normal-f3d45d8a.json` (baseline) and
`2026-12-08T11-14-42-045Z-normal-977cfa37.json` (implementation).

### Boxes

- Justified and done: IN-6d (row memoisation).
- Struck by the figures: IN-5's transition and `content-visibility`, and
  IN-6a.
- Not run here: `mise run test:browser` from Validation; review preparation
  runs the full validation.

### Follow-up: item boundaries in a tight list (2026-12-09)

The follow-up ticket named in "Decision" ("Streaming Markdown re-parses a
long list on every commit (no safe boundary)") is implemented in
`apps/web/src/lib/chat/rich-markdown/incremental-parse.ts` (commit
`bee9cdb81`). The incremental cache now also splits a tight list between two
unindented items: both halves are rendered on their own and their list
elements joined, so each stream commit parses only the items after the last
complete one. Each join is checked against both halves' parse trees, and the
equivalence tests cover list fixtures at every streamed prefix, keys at every
depth included.

Terminal echo, agent-visible (and idle in the first pair), three rounds of
200 keys at the default load (three build and two tool terminals, four
streaming agents), on beelink2 (Intel Core Ultra 9 285H, 16 cores, 62 GiB,
Linux), headless Chromium and the `dev:test` Vite renderer. One
credential-free profile (`echomd3002`, the same flags as above, loopback
model) served all four runs; the base build was the branch with
`incremental-parse.ts` swapped back to `main` at `c99e02ba0` in the working
tree. The profile was stopped and reset afterwards; no paid call was made.
Medians of the per-round figures, ms:

| Run | Build | Load, start → end | Variant | p50 | p95 | p99 | Long tasks per run, ms (r1 / r2 / r3) |
| --- | --- | --- | --- | ---: | ---: | ---: | --- |
| 1 | base | 15.8 → 11.9 | idle | 27.6 | 34.8 | 35.5 | 0 (0 / 0 / 0) |
| | | | agent-visible | 31.1 | 89.6 | 109.5 | 3,504 (5,114 / 1,771 / 3,504) |
| 2 | branch | 10.2 → 2.1 | idle | 27.2 | 34.5 | 35.3 | 0 (0 / 0 / 0) |
| | | | agent-visible | 30.3 | 45.8 | 50.8 | 0 (0 / 0 / 0) |
| 3 | base | 1.8 → 2.3 | agent-visible | 30.2 | 69.5 | 87.0 | 431 (576 / 426 / 431) |
| 4 | branch | 2.1 → 2.2 | agent-visible | 29.2 | 45.0 | 50.5 | 0 (0 / 0 / 0) |

No key timed out and every cell's agents streamed throughout. The longest
frame gap in an agent-visible cell was 133.4 ms (base) and 49.9 ms
(branch). Runs 3 and 4 were taken back to back at the same low load because
the load fell during run 2: the base build still recorded long tasks in every
round there, the branch none in any.

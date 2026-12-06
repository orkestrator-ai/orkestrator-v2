---
id: 2004
title: "Transcript row identity and per-update passes"
phase: 2
plan: "U-1, U-5, U-7, U-8, R-3"
status: done
depends_on: [1004]
blocked_by: ""
owner: "pipeline df7fc0cc5836"
branch: "transcript-row-identity-df7fc0cc5836-r1"
pr: ""
updated: 2026-12-06
---

# 2004 · Transcript row identity and per-update passes

- **Report:** [U. Renderer rendering and bundle](../../docs/reports/2026-12-05-efficiency.md#u-renderer-rendering-and-bundle) (U-1, U-5, U-7, U-8), [R. Renderer state and shell re-renders](../../docs/reports/2026-12-05-efficiency.md#r-renderer-state-and-shell-re-renders) (R-3)
- **Depends on:** [1004](1004-shell-rerenders-and-polls.md), for shared files (`VirtualizedMessageList.tsx`, `NativeMessage.*`)
- **Blocks:** [3002](3002-react-compiler-decision.md) (its measurement should run against fixed row identity)
- **Parallel with:** 1001–1003, 1005, 2001–2003, 2005–2009
- **Size:** M
- **Area:** `apps/web` chat and native-agent components. Read [`docs/architecture/rich-transcripts.md`](../../docs/architecture/rich-transcripts.md) first.

## Goal

While a turn streams, only the rows whose content changed re-render. A row
derived from an unchanged source row keeps its object identity, so
`memo(NativeMessage)` and the per-object caches work.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| U-1 | Derived transcript rows get a new object on every projection update: peer-mail carriers are re-parsed, goal turns and sub-agent carriers re-created, and rows decorated with background tasks, pinned agent parts or artifacts are spread. The cached `presentPeerMailRows` exists but only the tmux chat tab uses it. | `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:863-875`, `:1189-1206`; `lib/chat/client-only-messages.ts:351-377` (uncached), `:379-399` (cached); `lib/chat/goal-messages.ts:58-86`; `lib/chat/subork-messages.ts:18-30`; `lib/chat/native-message-adapters.ts:1404-1516`; `lib/chat/native-agent-pinning.ts:453`, `:492-533`; `lib/chat/artifact-publication-merge.ts:204-209`, `:272-281`, `:327-373` | traced | Medium–High |
| U-5 | Coordinator transcripts re-observe every mounted row and call `getBoundingClientRect` on each, on every DOM mutation while streaming. | `components/chat/VirtualizedMessageList.tsx:426-464`; `NativeChatShell.tsx:282-306`, `:717-732` | traced | Medium on coordinator tabs |
| U-7 | About 25 full-transcript passes run in the controller on every projection update (linear each, up to 4,096 rows). | `components/native-agent/AgentNativeTab.controller.tsx:842-1318` | traced | Low–Medium |
| U-8 | Settled markdown is re-parsed each time a row scrolls back into the virtual window; `rich-render-cache` has no parsed-markdown lane. | `components/chat/MessageMarkdown.tsx:344-349`, `:363`, `:389-395`, `:415-427`; `lib/chat/rich-render-cache.ts` | traced | Low–Medium |
| R-3 | Every change-projection event re-requests every mounted tool row (`reconcileToolPresentations()` runs before the interest check and forces a request per row), and an equal-revision reply still replaces each store entry, so every row re-renders. | `lib/changes/subscriptions.ts:165-169`, `:239-242`, `:244-295`, `:304`; `stores/changeProjectionStore.ts:67-109`, `:144-153`; `hooks/useChangeProjection.ts:79-81`, `:92` | re-checked | Medium–High |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** With the Profiler fixture the earlier E12 batch used (or a new one beside it), record commits and rendered-row counts for a streaming turn over a transcript that contains mail, a goal turn, a sub-agent carrier, a background task and an artifact. This item is structural enough to need the baseline.
- [x] **U-1, source-keyed caches.** Cache the peer-mail, goal-turn and sub-agent presentations in a `WeakMap` keyed on the source row object. Use the existing cached `presentPeerMailRows` in the native tab.
- [x] **U-1, decorating stages.** Make the four decorating stages (background tasks, pinned agent parts, artifact publication merge, sub-agent request text) return the previous output object when the source row and the decoration inputs are identical.
- [x] **U-5.** Derive the visible end from observed row intersections and drop the per-mutation re-observe and measure.
- [x] **U-7.** Fold adjacent passes over the transcript, and split settled rows from the live tail so settled rows are processed once. Do this after U-1 so the baseline separates the two effects.
- [x] **U-8.** Add a bounded parsed-markdown lane to `rich-render-cache` (byte and count bounds), keyed on the settled text and render options.
- [x] **R-3.** Reconcile only the tool rows whose presentation references the event's resource key (or debounce the reconcile); skip store replacement when the reply's revision equals the stored one; select only the hook's own projections with `useShallow`.

## Tests

- [x] An identity test per derived kind: two projection updates that change only the last row return the same object for every earlier mail, goal, sub-agent, background-task and artifact row.
- [x] A render-count test: a token batch on the live row does not re-render a settled `MailTile` or `ArtifactPart`.
- [x] The coordinator list calls `getBoundingClientRect` zero times for a mutation that does not change the range.
- [x] A row scrolled out and back does not re-parse its markdown; the cache evicts at its byte bound and at its count bound.
- [x] A change-projection event for one resource issues a tool-presentation request only for rows that reference it; an equal-revision reply keeps the store entry's identity.
- [x] The live row still updates on every token batch, and a revised earlier row (`revisedMessages`) still re-renders.

## Invariants to keep

- A transcript row is one model response; nothing here may merge or split rows.
- A changed row outside the live tail still reaches readers through `revisedMessages`: an identity cache keyed on the source row must miss when the source row object is replaced.
- Every cache added has a byte bound and a count bound. A `WeakMap` keyed on row objects is bounded by the rows the store retains; say so beside it.
- Live events stay incremental over authoritative snapshots: a debounced reconcile must still converge after the last event, and a missed event must still be recoverable from the snapshot.
- Unmount is not cancel.

## Decisions

1. **U-1, where identity is kept.**
   - `WeakMap` caches keyed on the source row, at each presenting function (recommended): local, no change to the store, freed with the row.
   - Compute derived rows in the projection store and store them: one place. Con: puts presentation in the store and enlarges its accounting.
2. **R-3, reconcile scope.**
   - Only rows referencing the event's resource key (recommended): exact, no added latency.
   - Debounce the whole reconcile: simpler. Con: still one request per conversation per window, and it delays a row's update.
3. **U-7 before or after 3002.**
   - Do the plain folds here and leave deeper restructuring to the compiler decision (recommended): the passes are in `useMemo` chains the compiler would not remove.

## Done when

- [x] The identity and render-count tests pass.
- [x] Before and after Profiler figures for the fixture are in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Follow the
frontend-to-browser cycle on a `dev:test` profile with a fake model: stream a
turn, scroll away and back, switch environment mid-turn and return, reload.
No visual change is intended; show images if anything visible changes. Review
preparation runs `mise run test`.

## Notes

### Re-check on the current tree (2026-12-06, main at `f5f7606ab`)

Every finding still holds; only line numbers drifted.

- **U-1.** The controller's presentation block is now at
  `AgentNativeTab.controller.tsx:862-875` and the `messages` memo at about
  `:1189`. `presentPeerMailRows` was still used only by the tmux chat tab.
  The session snapshot's `backgroundTasks`, `suborks` and `goal` are decoded
  afresh on every state read, so rows built from them (rowless task rows,
  sub-agent batch rows, goal status, standalone artifact publication rows)
  have no stable source object at all. Each decorating stage spread its row
  unconditionally.
- **U-5.** The per-mutation `querySelectorAll` + `ResizeObserver` +
  `MutationObserver` effect with one `getBoundingClientRect` per mounted row
  was still in `VirtualizedMessageList.tsx` (now about `:426-470`).
- **U-7.** The passes are as described. Two of them repeated the same scan:
  `collectRenderedBackgroundTaskIds` ran twice per update and
  `createNativeAgentSettleAnchors` up to three times (rowless rows, resume
  cleanup, pinning). `hasAuthoritativeUserMessage` was an unmemoised `.some`.
- **U-8.** `MessageMarkdown` re-ran remark/rehype on every mount; there was
  no parsed lane.
- **R-3.** `reconcileToolPresentations()` still ran for every projection
  event before the interest check, forcing one request per mounted tool row,
  and `applyToolPresentations` / `applyProjection` replaced entries whose
  revision and content were unchanged.

No box was struck.

### What changed

- **U-1.** `lib/chat/row-identity.ts` adds `shareEqual` (structural sharing),
  `DerivedRowCache` (a `WeakMap` keyed on the source row object, one slot per
  derived row) and `TranscriptRowIdentity` (a per-tab last pass, by id).
  - Goal-turn and `/subork` presentations are cached in `WeakMap`s keyed on
    the source row; peer mail tiles use the cached `presentPeerMailRows`,
    which the native tab now calls (one pass that also applies the goal and
    `/subork` presenters to the other rows).
  - The background-task decoration, pinned-part retention and pinned cards,
    and the artifact merge, publication rows, stripped rows and held rows all
    return the previous object through a `DerivedRowCache` when the source
    row is the same and the output is equal.
  - The controller passes the final transcript through a per-tab
    `TranscriptRowIdentity`, which catches rows built from freshly decoded
    session state (sub-agent batches, goal status, rowless task rows,
    standalone publication rows). It returns the previous array when nothing
    changed.
  - Bounds: each `WeakMap` is bounded by the rows the projection store
    retains; `TranscriptRowIdentity` holds only the rows of the latest pass,
    which the transcript already holds. Comments beside each say so.
  - A replaced source row (a `revisedMessages` copy) is a new key and is
    built afresh; a changed row's content makes `shareEqual` return a new
    object, so it re-renders.
- **U-5.** The coordinator reads the last intersecting row from the existing
  transcript IntersectionObserver. A history prepend re-reads the local
  indices of those rows even if no observer or virtualizer event fires.
- **U-7 (plain folds, Decision 3).**
  - `collectRenderedBackgroundTaskIds` and `createNativeAgentSettleAnchors`
    are cached per transcript array, so each runs once per update.
  - The authoritative-ids pass and the has-user check are one memoised pass.
  - The display-ids filter and map are one loop.
  - Mail, goal and `/subork` presentation are one pass, cached per row.
  - 2026-12-06 review: the folds and identity reuse were in place, but
    background-task decoration and pinned-part extraction still processed
    settled rows on live updates. The rework below closes that.
- **U-7 (settled rows split from the live tail).**
  - Background-task decoration moved to `lib/chat/claude-background-task-states.ts`
    (with its shared helpers in the leaf `background-task-records.ts`, both
    re-exported from `native-message-adapters.ts`, which drops from 2,061 to
    about 1,500 lines). What a row's own parts say about tasks (its tool
    parts, whether each is a sub-agent launch, the task id recovered from its
    launch output) is read once per source row object. Each pass resolves only
    the outside inputs each tool part reads (its task records, whether the
    resume scan cleaned it up, whether a pending launch could still run) and
    reuses the row's previous result when they are equal to last pass's.
    Rows with no tool part are skipped. A per-tab cache keeps one join keyed on
    the ordered tool-bearing source rows and their positions, the task snapshot
    and the turn context. Text-only batches still check these dependencies,
    then reuse the join without rebuilding indexes or resolving task inputs.
    When a dependency changes, the indexes and inputs are rebuilt, while rows
    with equal resolved inputs keep their decorated result.
  - `pinNativeAgentParts` caches each source row's extraction with the settle
    stamps it resolved and the anchors they got. It reuses the extraction while
    every stamp still resolves to the same anchor (a new row with an earlier
    clock can move one) and builds the retained row once. Re-anchoring drops
    old placement slots for the source row.
  - Goal status and sub-agent batch rows, rebuilt from session state decoded
    afresh on every poll, pass through a second per-tab `TranscriptRowIdentity`
    before pinning, so they count as settled too.
  - Bounds: both new caches are `WeakMap`s keyed on the source row, bounded by
    the rows the projection store retains; a replaced row (`revisedMessages`)
    is a new key and is processed afresh. The comments beside them say so.
  - `lib/chat/transcript-pass-counters.ts` measures task facts, both launch
    index passes, task input resolution, decoration and pin extraction.
- **U-8.** `ParsedMarkdownCache` in `rich-render-cache.ts`: an LRU of parsed
  markdown element trees keyed on the settled text and the identity of the
  plugin and component options. Bounds: 256 entries and 8 MiB, with an
  estimated charge for the source key, elements, props, arrays and strings.
  An entry over a quarter of the byte bound is
  never stored. A streaming (`live`) block is not cached. Every rich-content
  clear (logout, node, environment, conversation) empties it.
- **R-3.** A projection event re-requests only tool rows whose presentation
  names the event's operation or lists the event's resource key, plus rows
  that have no presentation or whose latest refresh failed. A resync still
  reconciles every mounted row. A failed refresh triggered by matching
  evidence gets one immediate follow-up for the still-mounted row, even if
  the event stream has gone quiet. An equal-revision reply with equal
  content keeps the store entry, and the store state when nothing changed.
  `useToolChangePresentation` selects only its own projections with
  `useShallow`.

### Measurements

U-1 baseline fixture: `AgentNativeTab.row-identity.test.tsx`, a Claude tab
with nine settled rows (start, mail carrier, goal carrier, `/subork` carrier,
a Task launch joined to a background task, an artifact, a prompt, plus the
derived sub-agent batch and goal status) and ten token batches on the live
row. Each batch also decodes the session state afresh. Run from `apps/web`
with `ROW_IDENTITY_REPORT=1 bun test
src/components/native-agent/AgentNativeTab.row-identity.test.tsx`. Rows are
counted when `NativeMessage`'s props differ shallowly from the last render,
which is what `memo(NativeMessage)` decides on (a React Profiler fires even
when the memoised row bails out, so it cannot count this). The fixture also
counts the actual render functions of `MailTile` and `ArtifactPart`. Both
mount and neither renders during the ten measured batches.

| Measure (10 batches) | Before (`f5f7606ab`) | After |
| --- | --- | --- |
| Commits | 22 | 21 |
| Settled-row renders | 70 (7 of 9 rows every batch) | 0 |
| New settled row objects | 60 | 0 |
| Live-row renders | 10 | 10 |

Before, these rows re-rendered on every batch: the mail tile, the goal turn,
the `/subork` row, the artifact row, the pinned settled-agents card, the goal
status row and the sub-agent batch row.

Other findings, from their tests:

| Finding | Measure | Before | After |
| --- | --- | --- | --- |
| U-5 | `getBoundingClientRect` calls for 5 streamed mutations (happy-dom stops after the viewport read; a browser also reads every mounted row) | 5 | 0 |
| U-8 | Parses for a settled block scrolled out and back | 2 | 1 |
| R-3 | Tool-presentation requests for one operation's event, 3 mounted rows | 3 | 1 |
| R-3 | Requests for an environment-level event, attributed rows only | 2 | 0 |
| R-3 | Equal-revision reply | entry replaced | identity kept |
| R-3 | Tool row renders for another resource's projection | 1 | 0 |

U-7, the settled/live split, measured separately from U-1 with the same
fixture and command, by the counters in `transcript-pass-counters.ts` over
the ten batches. "Before" is `b56257b5c` (the folds and U-1 identity in place)
with the same counters added at the per-row loops; "after" is this change.

| Measure (10 batches) | Before (`b56257b5c`) | After |
| --- | --- | --- |
| Rows read for task facts | 80 (8 rows every batch) | 10 (the live row) |
| Rows decorated with background-task state | 80 | 0 |
| Rows walked for pinned agent cards | 100 (10 rows every batch) | 10 (the live row) |
| Settled-row renders | 0 | 0 |
| Live-row renders | 10 | 10 |

A second fixture uses 64 settled tool rows and ten text batches, with
identical task values decoded afresh in each batch. It compares the per-row
decoration cache alone with the native tab's per-tab join cache.

| Measure (10 batches) | Per-row cache | Per-tab join cache |
| --- | --- | --- |
| Agent launch index tool visits | 640 | 0 |
| Background-task launch index tool visits | 640 | 0 |
| Task input resolutions | 640 | 0 |
| Rows redecorated | 0 | 0 |

### Behaviour notes

- The native tab now uses the shared peer-mail presenter, which strips system
  instructions before the carrier check and dedupes mail by id, as the tmux
  tab already did.
- Coordinator Actions use the actual viewport cutoff, so rows mounted in
  bottom overscan cannot displace cards from the ten-card list. A keyed row
  changing index refreshes the cutoff without remeasuring. Mount and row swaps
  keep the last cutoff until there is an intersecting row to report.
- `collectRenderedBackgroundTaskIds` now returns a `ReadonlySet`.
- The render-count test counts `NativeMessage` row renders. A settled
  `MailTile` or `ArtifactPart` renders only inside its row, so a row that
  does not render renders neither.

### Validation

- Run on this branch (2026-12-06): web typecheck, `bun fmt --check` and
  oxlint on the touched files, the 50 owning test files (1,291 tests, all
  passing) and `mise run test:browser` (passed, 922 s).
- Address Findings (2026-12-06): the 27 owning test files passed all 782
  tests. Web and browser-spec typechecks passed. The real Virtuoso browser
  regression confirmed that an overscan row leaves the tenth card in place
  until its row enters the viewport, and that scrolling back restores the
  displaced card.
- The credential-free `dev:test --fixture --headless --agent-platforms pi`
  profile `address-transcript-2004-df7fc0` passed the real browser gateway
  smoke and the loopback-model transcript cycle at 1440 × 950. The test
  streamed a reply, scrolled away and back, switched to a second fixture
  environment while the reply was in flight, released the final chunk there,
  then returned and reloaded. The settled reply and idle controls persisted.
  The profile was stopped and reset.
- A production-mode Bun heap probe with 32 distinct Markdown parses per case
  held 32 plain entries (about 1.79 MiB heap growth) and seven dense entries
  (about 3.00 MiB heap growth after 25 evictions). Each of the larger dense
  parses exceeded the per-entry estimate limit and was skipped. This was an
  isolated parser probe.
- U-7 rework (2026-12-06): web typecheck, `bun fmt --check` and oxlint on
  the touched files, the new `claude-background-task-states.test.ts`, the
  fixture with its U-7 assertions, and every test under `src/lib/chat`,
  `src/components/native-agent` and `src/components/chat` (3,622 tests across
  216 files, all passing). `mise run guards` reported only the two problems
  already triaged as unrelated (`TicketSyncStrip.tsx` baseline,
  `AgentInfoButton.test.tsx`), in files this item does not touch.

## Work log

- 2026-12-06: Re-checked every finding against `f5f7606ab`; built the
  baseline fixture and recorded the before figures.
- 2026-12-06: U-1 (`bdcbedc72`), U-5 and U-8 (`04624b22c`), R-3
  (`7774ab05e`), U-7 folds and the unit identity tests (`592ecd7c2`), typing
  fix (`f372debc9`). Recorded the after figures.
- 2026-12-06: U-7 settled/live split: background-task decoration and pinned
  extraction skip unchanged settled rows; session-state rows are stabilised
  before pinning. Recorded the U-7 before and after counters. Status done.

- 2026-12-06: Follow-up review added a one-window task join cache and measured
  launch indexing and input resolution with 64 settled tool rows. Fixed cutoff
  reporting, one-shot refresh recovery and obsolete pinned placements. Added
  actual card render counts and native-tab mail carrier coverage.

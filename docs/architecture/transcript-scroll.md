# Transcript scrolling

Status: Living — how a transcript viewport decides and writes its position.

Every transcript list (`VirtualizedMessageList`, used by the native agent tab,
reviewers, build pipelines, the Claude tmux tab and the spec chat) gets its
scroll behaviour from one `TranscriptScrollController` per mounted viewport,
created by `useVirtuosoScrollState`. The controller is the only code that
writes the transcript's scroll position; React Virtuoso renders and measures.

| Module | Role |
| --- | --- |
| `apps/web/src/lib/transcript-scroll/scroll-intent.ts` | Pure transition function: follow intent, pauses, the current navigation and its generation |
| `apps/web/src/lib/transcript-scroll/transcript-scroll-controller.ts` | The owner: input, observers, bounded navigations, measured convergence, anchors, diagnostics |
| `apps/web/src/lib/transcript-scroll/frame-settle.ts` | One call after a frame's callbacks and before its paint, whatever order they ran in |
| `apps/web/src/lib/transcript-scroll/transcript-dom.ts` | Lookups in the rendered rows: a source part, a running tool-group fold |
| `apps/web/src/lib/transcript-scroll/virtuoso-scroll-adapter.ts` | The only code touching the raw `VirtuosoHandle` or writing the scroller |
| `apps/web/src/lib/transcript-scroll/scroll-input.ts` | Which input will actually move the transcript (nested scrollers, editors, modals) |
| `apps/web/src/lib/transcript-scroll/prepend.ts` | Pure-prepend detection for `firstItemIndex` |
| `apps/web/src/lib/transcript-scroll/keep-mounted.ts` | Bounded keep-mounted rule shared by the transcript and inner group viewports |
| `apps/web/src/lib/transcript-scroll/arrivals.ts` | Live arrivals: which appended rows and group calls grow in, and their entrance |
| `apps/web/src/hooks/useVirtuosoScrollState.ts` | Hook: lifetime, persistence, activation policy, compatible return shape |
| `apps/web/src/hooks/useHeldTranscriptPlace.ts` | History paging: semantic place, source indexes, pre-commit re-capture |
| `patches/react-virtuoso@4.18.19.patch` | `cancelPendingNavigation()` on the Virtuoso handle; upward compensation that survives slow frames; rows measured before a browser clamp is reported; a reader who turns down right after a correction, or before a row mounted above is measured, stays put |

## Intent and ownership

The viewport is **following**, **reading**, **navigating** (a bounded
operation owns it) or **inactive**.

- Follow is intent. Growth that leaves the viewport short of the end never
  ends following; a navigation or measurement that lands near the end never
  starts it. Only the reader leaving the end (their own movement, one pixel
  is enough), arriving at it (their own movement), or asking for the latest
  message changes it. Virtuoso's `atBottomStateChange` updates the UI only.
- The UI's `isAtBottom` (the "Scroll down" button, the pinned refresh
  shimmer) is the geometry, or following that may run, or a latest journey
  that has reached the end. Growth reaches a follower a moment before its
  pin, so geometry alone flickered false while content streamed; the native
  dock reserves its own height (button included) below the transcript, so
  each flicker pushed the transcript up and snapped it back
  (`NativeFollowStability.spec.ts`). Idle upward movement away without end
  growth releases follow even without classified input (browser find,
  focus navigation, assistive technology), so the control remains available
  after the dock lays out again.
- Movement is judged on the geometry its `scroll` event arrived with, read in
  the window's capture phase. Virtuoso's own listener runs before the
  controller's and re-renders synchronously: it can grow the dock (the "Scroll
  down" button) or mount rows above that measure shorter, which clamps the
  offset to the end for a frame. Judged after that, a small upward move read as
  growth or as still being at the end, and the reader was pulled back.
- A clamp that growth follows is not the reader's movement. The browser
  reports a clamp only in the next frame's `scroll` event; when the
  list shrank, clamped a follower and grew again before it, the one event
  showed a lower offset with a gap below it and released follow short of the
  latest row (flake 1601). So while the end is not where the last resize
  delivery or pin left it (`laidOutEnd`), idle movement keeps follow when it
  stops at that delivered end, which is a clamp, or within one viewport of the
  current end, since a shorter list laid out twice in one frame is never
  delivered. A longer jump (browser find, focus navigation) releases follow
  whether or not the layout change has been delivered.
- A growth pin retires the library's pending navigation first
  (`cancelPendingNavigation`). Virtuoso retries its last index navigation when
  rows refresh within 150 ms, and after a remount that is the restored offset:
  the retry undid the pin and read as the reader leaving, so a transcript
  reopened while it streamed stopped following (flake 10150).
- Every navigation (latest, find, message link, history, restore, row) is one
  operation with a generation. Starting one retires the previous one at every
  layer: its frames, the library's pending work (`cancelPendingNavigation`)
  and, after user input, a native smooth scroll in flight (one same-position
  instant write). Every callback re-checks the generation before writing.
- Find refines its row navigation onto the match's box (a `rect` target).
  The box names its row: when the rows above measure shorter than estimated
  and the list moves that row out of its rendered window, the box no longer
  resolves, so the navigation returns to the row by index, with the same
  re-issue bound as a row target, and the list resolves the box afresh in the
  remounted row (`retarget` restarts the unmounted count). Without the row the
  first find on a freshly opened transcript ran out its budget above the match
  (`e2e/FirstFindLands.spec.ts`).
- Pauses (`selection`, `find`, `expanded-artifact`) are idempotent reason
  tokens. Taking one retires an incompatible operation (find keeps its own
  navigation). Releasing the last owes a still-following reader the growth
  that arrived meanwhile — unless a navigation or their own movement
  superseded the pause.
- Literal `false` reaches Virtuoso's `followOutput` whenever following may not
  run (`scrollProps.followEnabled`): its size and viewport paths test
  `followOutput !== false`, so a function returning false still scrolls.
  The same rule applies to the inner group viewport.

### Eased navigation

`glideTo` is `navigateTo` with an ease-in, ease-out curve, used by the prompt
navigator (`TranscriptPromptNavigator`, on the native chat shell's left edge).
It is an ordinary row navigation: reader input retires it, reduced motion makes
it a jump, and it ends by converging on measured geometry like any other.

- The curve is applied to the target row's offset in the viewport, not to
  `scrollTop`. Rows measured during the movement shift `scrollTop` without
  moving the target off its curve, and a destination past the end of the
  transcript is replaced by where the scroller stops, so it still decelerates.
- A rendered target gets one curve, scaled to its distance.
- An unrendered target has no known distance, and flying through the rows
  between would mount all of them. The viewport instead eases out of its place
  for one leg, the virtualizer places the target, and a second leg eases in
  from exactly one leg short of where the journey can stop. Equal legs over
  equal distances meet at the same speed, so the jump between them is not seen
  as a stop.

### Reader input

`scroll-input.ts` classifies wheel (ignoring pinch-zoom, mostly horizontal
motion and nested scrollers that consume it, honouring
`overscroll-behavior`), keys (Home/End, Page, arrows, Space and Shift+Space;
never in editors, with modifiers, while a modal owns the keyboard or on a
button), touch (past a 6 px slop, vertical only) and pointer-held movement
(scrollbar drags). Any of these that will move the transcript retires the
current navigation, in either direction. A raw `scroll` event alone is not
intent; during a navigation, movement counts as the reader's only with a held
pointer or input given after the navigation began, because the tail of an
earlier gesture overlaps the virtualizer's own compensation writes.

A follower's first upward wheel tick must leave the end even when the list
shrinks under it. WebKit animates a wheel tick, and its first step can move up
by about as much as the list shrinks in the same frame (rows coming into view
measure shorter than estimated), so the browser clamps the offset to the new
end and the reader still reads as following. Virtuoso then moves the offset up
to keep the rows on screen in place, and the resize delivery that reports the
shrink reaches the growth pin in the same task, before that movement's
`scroll` event. Pinning there put the reader back at the end and cancelled the
animation, so the tick moved nothing: in Playwright's Linux WebKit 9 of 20
first ticks under load, and most of CI's Mobile shell (webkit) runs before
`e2e/InspectorTranscriptHide.spec.ts` retried the tick. Playwright's macOS
WebKit did not show it (40 of 40 single ticks moved). So for a second after
upward input (`UPWARD_INPUT_HOLD_MS`, longer than the 250 ms input window
because a loaded WebKit was seen compensating 555 ms after the wheel event),
an offset below the last observed one that ends away from the end is the
reader's departure, not growth to pin (`readerMovedUpUnobserved`). Movement
long after the input, after downward input, or after a navigation that began
since the input (return to latest, find, a glide) is still pinned: any
navigation retires the hold, so a compensation that follows a reader's return
to latest is not read as the earlier tick's departure. The spec now asserts
that one tick leaves the end.

## Measured convergence

Navigations converge on geometry, not on timers. A row target that is not
rendered gets one index navigation (local index, resolved by row key first);
from then on each frame and each resize delivery measures the target against
its desired offset and writes at most one correction per phase per frame.

- Converged: within 1 px for two frames with no measurement change (no
  resize delivery, no virtualizer scroll compensation) between them.
  Clamped boundaries are a legitimate outcome.
- Budget: 30 frames or 750 ms, then the operation ends where it stands. The
  750 ms deadline applies only after 12 frames (`MIN_FRAMES_BEFORE_DEADLINE`):
  a starved renderer drew frames 150–200 ms apart, and a history jump that
  needs 7 or 8 frames ended `expired` after 4 or 5 (flake 10128). A target
  still not rendered re-issues index navigation at most twice.
- A running tool-group fold extends it. While a group in the transcript is
  folding or opening (`toolGroupFolding`), no row or box navigation settles and
  its budget starts again each frame, so both are counted from the fold's end.
  The hold on a reader's place across a fold above them otherwise ended inside
  it: the easing starts under a pixel a frame, which read as converged, and at
  120 Hz the 30 frames last half of the 500 ms. The rest of the fold then moved
  the reader (69.5 px, flake 10774) unless Virtuoso still had an upward scroll
  direction and compensated by itself. A fold is finite, and the reader's input
  still cancels the hold at once.
- Pre-paint: resize deliveries reconcile synchronously, and so does the
  mutation observer during an operation (list margin and header changes resize
  nothing). The operation's frame is re-requested from each resize delivery
  so it runs after the frame Virtuoso requests for its own measurements.
- End of frame: that order holds only where resize observers are delivered in
  the order they were created, as in Chromium. WebKit delivers them in the order
  they first observed something, and the controller observes the scroller before
  the list mounts, so there the operation's frame ran first. New rows that
  measured shorter were corrected before paint, then compensated a second time
  by Virtuoso after the operation's frame, and the reader's place was drawn up to
  246 px away for one frame (flake
  [10971](../tests/flaky-tests/aggregate-validation-runs/10971-webkit-transcript-specs-under-host-load.md)).
  So each frame of a row or box navigation asks `FrameSettle` for one more
  measurement: it observes the scroller afresh, which both engines deliver after
  all of that frame's callbacks and before its paint. It may write one correction
  of its own. Glides and the journey to the latest message do not use it.
- That measurement also confirms convergence. The list can still move after the
  operation's callback in the second stable frame, so the operation ends only
  once the end of that frame finds the target in place and the list's height
  unchanged; a correction or a height change starts the two frames again. A
  scroller with no box gets no delivery, and one more stable frame ends it. An
  operation that its budget ends is not measured again.
- A row target stays mounted while it converges, within the keep-mounted
  bound; beyond it the protection is released.
- When that protection ends the window shrinks, and a spacer takes the place of
  the rows that leave it. Nothing scrolls, so nothing would correct a spacer of
  another height. Virtuoso rounds each row's height by default; the transcript
  passes `itemSize` to keep the fraction. With rounded heights five rows left the
  window 1.25 px taller, and a prompt-rail glide came to rest that much further
  from its place than where it had converged (flake 10971).
- Protection overscan only grows for one protected row
  (`useRatchetedOverscan`). A larger overscan re-renders the list, and the
  range measured during that re-render can need less, which would shrink it
  and re-render again: without the ratchet that cycled until React's update
  depth limit (a reader moving while a history page loads).

### Reflow

A change of the scroller's width re-wraps text, and Virtuoso keeps
`scrollTop`, so a reader's row would move by however much the rows above it
grew or shrank (114 px for a 1200 → 420 px window in the long fixture). The
controller observes the scroller itself; on a width change while reading, it
starts a bounded `reflow` navigation to the place captured before it (the
reading anchor, refreshed when the reader's scrolling or a measurement change
settles). Its first correction runs in the operation frame, after Virtuoso has
applied the new row sizes; correcting in the resize delivery as well
compensated the same growth twice for one painted frame. A follower is kept at
the end by growth, and another navigation keeps converging on its own target.
A hidden pane (zero width) keeps its last width, so showing it at another
width counts as a reflow. A width change while a history recovery is pending
only records the new width (see below). Persisted pixel snapshots from
another layout are not restored (see Activation and persistence).

Growing the keep-mounted overscan (a row takes focus or a selection) is held
the same way (`holdPlaceAcrossOverscan`). It mounts rows Virtuoso has only
estimated (320 px); when rows above the viewport measure shorter, Virtuoso does
not always compensate, and the rows on screen jumped with no scroll event (464
px in the long fixture when a link was focused, which moved a clicked PR link
off screen before the PR pane even opened). The hold restores the settled
reading anchor. A follower is not held, and neither is a pointer held on the
scroller itself (a scrollbar drag); a pointer held on content (the click that
focused a link) is.

The hold restores the place a frame later, which is too late for a click: a
press focuses its control at pointerdown, and a released reader near the end
is clamped as the protected rows measure, so the control moved before
pointerup and the click was lost (flake 9980). For a reader who is not at the
end, `VirtualizedMessageList` therefore protects focus that arrives
during a press in the task after the press ends. The offset decides, not only
follow (`followsAtEnd`): a control scrolled into view for the press moves the
list before the `scroll` event that releases follow is dispatched. The press ends at
`pointerup` or `pointercancel`, or, when no release arrives, at a
non-modifier key, a context menu, a native drag or the window losing focus,
so a lost release cannot defer later keyboard focus. Focus that moves
outside a press supersedes a protection the press left pending. A follower at
the end is protected at pointerdown as before.

## Semantic anchors and history

A place is `{ rowKey, index, partId, offsetPx, inner? }`: a display row by
identity, optionally a source part inside it (`data-transcript-part-id`, set
for tool calls and prose parts that carry a source part id), and that
element's top relative to the viewport.

- `HeldTranscriptPlace` resolves a held place through indexed maps built once
  per projection: source part → row, row id → row, boundary source → row.
  When nothing survives it restores nothing (never the latest message).
- The list re-captures the place immediately before each data commit while a
  history page is held (`getSnapshotBeforeUpdate`), so a reader who moved
  while the page loaded is held where they are now.
- A pure prepend of `k` display rows lowers `firstItemIndex` by `k` in the
  same render (`pureprependCount` over row keys, tolerating a live append or
  a replaced streaming tail, and locating a renamed head by its second row).
  Virtuoso then keeps the rows on screen; measured convergence settles the
  estimate error.
- Index spaces: `itemContent`, `computeItemKey` and `rangeChanged` receive
  absolute indices (offset by `firstItemIndex`) and are normalized at the
  list boundary; `scrollToIndex` takes the local index. Everything else
  (find matches, `data-chat-message-index`, protected rows) is local.
- Coalesced tool runs keep a surviving row id while any member survives (a
  page merging calls in front, live calls behind), so they are not renamed and
  remounted. Projections parsed afresh on every read (reviewers) pass a
  caller-owned alias map, pruned to the projection.
- A held place is only as exact as the scroll range allows. A long tool-only
  conversation folds into one group, so its whole transcript (prompt, folded
  group, answer) can be shorter than the viewport once the last page lands.
  The rows the page put above the held row then push it down, and the
  controller ends `clamped` at the top. Nothing can hold that place without
  inventing blank space below the transcript. With room to scroll the same
  page converges to the pixel (`TranscriptPaging.spec.ts`, the folded-group
  cases). Checks of a held place therefore compare the list's position with
  the position that holds the row, limited to the scroll range, rather than
  the row's offset alone.
- History can also drop from under a reader. A new history epoch (a bridge
  restart), or a live tail that joins nothing the tab holds (the first Codex
  replay after live streaming renames every row), makes the session hook fall
  back to the bare live tail, because it cannot tell a replay from a rewritten
  history. `useRestorePlaceAfterHistoryDrop` then notices that a commit took
  the reader's source part from the front while they were not following,
  pages history back until that part (a call id, which a Codex replay keeps)
  reappears, and scrolls to it at its old offset. It gives up after 8 pages
  that bring rows but not the part, 12 empty pages retried 750 ms apart, when
  history runs out, or when newer reader input/navigation supersedes its
  captured controller generation. Source-part loss is checked even if the
  coalesced display head keeps its id. Each independent drop can restore the
  same call again. Recovered history waits for an active, mounted viewport
  and an accepted navigation; ordinary held-page restoration and automatic
  paging stand aside meanwhile. A remounted controller inherits its persisted
  semantic anchor, so a missing part in its first live tail is recoverable
  too. Activation waits while that history recovery owns the place, and so
  does a width reflow: the drop usually shortens the list enough to remove a
  classic vertical scrollbar, which widens the scroller, and a `reflow`
  navigation then would supersede the recovery's generation and leave the
  reader on the bare tail (found in the Electron window on 2026-11-11;
  headless Chromium hides scrollbars). Covered live by
  `transcript-paging-live.spec.ts`'s Codex bridge-restart step, in the browser,
  in the Electron window (`ORKESTRATOR_AGENT_TEST_PAGING_CLIENT=electron`) and
  in a container environment (`ORKESTRATOR_AGENT_TEST_PAGING_ENVIRONMENT=container`).

## Tool-run grouping

8307 (retired), task 1 is done. Adjacent visible tool-only assistant rows with
the same model, turn and plan-review flag form one run. The renderer collects
the source rows and groups a fresh run's parts once. It keeps the first source
and settle timestamp for the head, the last source for the tail, and the newest
row timestamp for display.

A weak cache keyed by the ordered source objects reuses an unchanged group's
display row. A live append can reuse the longest cached prefix. If that prefix
is one tool group, only the suffix needs classifying and timestamping before
the two are joined. The display ID aliases still apply after grouping, so a
retained card can stay mounted and open as its run grows.

The pairwise cache previously reused an unchanged prefix but regrouped every
intermediate prefix on a cold read. Caching only the displayed runs requires
one cache entry per source position on a fresh run and avoids building those
intermediate rows.

### Chromium measurements

Median milliseconds in headless Chromium 158.0.8127.18 on Linux, using the
production grouping function bundled for the browser at baseline `8814de571`
and after the change. After warmup, each of 21 samples per size grouped fresh
objects with one timestamped tool call per row in the same turn. The append
added one new row to that already grouped run with all prefix objects retained.
The benchmark timed grouping alone, before React renders, and checked identity
reuse on repeated reads of both the prefix and the extended run.

| Initial rows | Fresh before | Fresh after | Append before | Append after |
| ---: | ---: | ---: | ---: | ---: |
| 128 | 2.710 | 0.125 | 0.055 | 0.020 |
| 256 | 10.595 | 0.210 | 0.110 | 0.030 |
| 512 | 41.495 | 0.380 | 0.200 | 0.040 |
| 1,024 | 164.540 | 0.745 | 0.415 | 0.080 |

## Activation and persistence

`activation: "respect-intent"` (agent tabs, reviewers, Claude tmux):

- a follower catches up to the latest message in one bounded journey;
- a detached reader returns to their semantic place (captured as they left,
  or the last place captured while reading when the pane is already hidden);
- an explicit "scroll to message" request pending for the tab
  (`explicitTargetPending`) wins over both; if it is dropped without
  navigating, the deferred activation runs then.

`activation: "latest"` is the documented exception for views that show what
is happening now: the build pipeline transcript, the Graph Run transcript and
the spec chat.

A view hidden inside a host that stays active passes `visible` separately
from `isActive`; the view is active only while both are true. When it comes
back with the host active throughout (the pipeline inspector's Ticket node or
a Tests view, then the stage again), the policy is not applied: a follower
catches up to the latest message, and a detached reader stays at the offset
the hidden element kept, under either policy. That offset is used rather than
the semantic anchor because a reader looking at the review report in the
footer has no row on screen, so their last captured anchor is an older place.
The `latest` jump applies once the host itself has been left, even if the view
was hidden at the time. A view whose one mounted list is reused for other
content also passes `viewKey` (the pipeline passes the stage's session key):
when the key it comes back with differs from the last key it showed while
active, the return is not a view return, and the list opens at the newest
message under either policy, because no place in the old content belongs to
the new one. The comparison uses the last key shown, not the key of the render
that hid the view: selecting a node whose remembered inspector view is Tests
hides the transcript and hands it that node's session in one render. So
Ticket and back to the same stage keeps the place, while Ticket (or a node
left on its Tests view) and then a different stage shows that stage's newest
message. The build pipeline transcript passes `visible` and `viewKey`; the
Graph Run transcript unmounts in its Details view instead. Before 2026-11-11
the pipeline folded `visible` into `isActive`, so every return to a stage went
to the newest message although its comments said the place was kept (to-do
5620, retired 2026-11-11). `useVirtuosoScrollState.return.test.ts` covers
both kinds of return under both policies, and a changed `viewKey` (including
one that arrives in the hiding render), with animation frames held and drained
rather than a wall-clock wait.
`InspectorTranscriptHide.spec.ts` checks a reader's first visible frame and
settled offset after Ticket and back, in Chromium and WebKit, with and without
the review report. Its Ticket-then-another-stage case (`longTranscript=stages`)
checks that the other stage settles at its newest message, and a Prepare node
left on its Tests view (`scenario=validation&longTranscript=stages`) checks that
its transcript opens at its newest message after another stage. Both were
added on 2026-11-11 and pass in Chromium and in Playwright WebKit (build 2388).

The two inspector transcripts were measured across a pane hide on 2026-11-05,
in Playwright WebKit (build 2370) and Chromium, at phone and desktop widths
(`e2e/InspectorTranscriptHide.spec.ts`). Every case settled on the newest
message and left the overview's offset alone. They do not use
`useScrollOffsetAcrossHide`; the controller keeps their offset itself.

WebKit puts a re-shown scroller's offset back during a layout that has not yet
sized the contents of a container query container inside it, so the offset is
clamped to a range short by that content, and `scroll` fires at the clamped
offset before the frame's animation callbacks. In a pipeline transcript the
container is the review report in the footer: a reader near the end, or a
follower, came back 466 px (desktop) higher than they left
([flake 6380](../tests/flaky-tests/web-ui/6380-inspector-transcript-hide-webkit-offset.md),
to-do 5620 task 2, retired 2026-11-11). When the scroller is, or wraps, the container, that range would be 0,
which fits the reset to the top that to-do 0860 (retired 2026-11-10) found
in the Multi Review inspector tail (see
[`build-pipeline-view.md`](build-pipeline-view.md#shared-flow-graph)). So the
controller keeps the offset it last observed while the scroller had a box;
once a resize delivery has measured it at zero height, the first
`scroll` or resize delivery after the show writes that offset back, upward
only, since the clamp only lowers it and following growth raises it (Chromium
keeps it, so nothing is written there). That `scroll` is the browser's, not the
reader's: it does not release a follower. A navigation started since the show
(activation) owns the viewport, so the old offset is not written over it.

Both of these run from a `scroll` listener in the window's capture phase, which
sees the scroller's events before any listener on the scroller, Virtuoso's
included. A `scroll` that reaches it while the scroller has no box (one queued
before a hide and dispatched in the frame after it, reading 0 for every
metric) notes the hide and is stopped there: read by Virtuoso it rendered the
list's first rows, and the offset the engine restored on show was clamped to
their shorter range. The write-back on show happens there too, before
Virtuoso reads the clamped offset and renders an unmeasured row at it, which
would clamp the write-back again
([flake 9981](../tests/flaky-tests/web-ui/9981-inspector-reader-place-webkit-restore.md)).

CI runs `InspectorTranscriptHide.spec.ts` in both Chromium and WebKit, in
both viewport projects. It records the reader's offset once it has held for 5
animation frames (WebKit animates the wheel, and Virtuoso then corrects row
estimates), samples the reader's first visible animation frame with a probe
armed before showing the pane, then checks latest-on-activation.
For both the follower and reader, it samples every animation frame for 750 ms
after reaching the end, checking that the transcript stays at the end and the
overview stays at its saved offset. This bounds the settling claim to that
observation window; it does not qualify real Safari.

Persisted entries (bounded LRU, 200) hold the validated Virtuoso snapshot,
follow intent, the semantic anchor, the scroller width and the layout the
snapshot was measured under (window width and root font size), under a
format version that drops entries from another build. After a reflow the
pixel snapshot is not restored; the semantic anchor places the reader.

## Tool groups

`NativeMessage.tool-group.tsx` renders a run of tool calls in one stable host
whose body never exceeds `min(28rem, 55dvh)`, expanded details included.

- From `TOOL_GROUP_FOLD_MIN_CALLS` (3) calls a head line appears. A group the
  reader saw unfolded folds when it crosses the threshold: its body animates
  its layout height to zero over 500 ms while the head line grows in, in the
  same host (`--tool-group-fold-duration`). A group that arrives long starts
  folded without animating. From then on folding is the reader's, and opening
  and folding animate the same way. The bottom-anchored transcript follows
  the height as it animates; reduced motion makes both immediate.
- From `TOOL_GROUP_VIRTUALIZE_MIN_ENTRIES` (12) entries the body is an inner
  Virtuoso viewport (`data-transcript-inner-viewport`). It owns its scroll
  position and follow preference (a live group opens following its newest
  call, a finished one at its first), keeps place across history merges with
  its own `firstItemIndex`, and protects a selection (or else focus) with the
  shared bound.
  Entries are memoized on the member object and keyed by call id.
- Opening is remembered in `messagePartExpansionStore`, keyed by call id
  within the transcript scope rather than by row: a group by its members'
  call ids, and a call's own disclosure (its output, deferred or not) by its
  own (`toolExpansionKey` in `NativeMessage.shared.tsx`). Coalescing renames
  the row that holds a group whenever earlier rows merge in front of it, and
  Codex's first replay after live streaming renames every row while each call
  keeps its id, so neither may fold what the reader opened. A call without a
  provider id falls back to its row-scoped part key. Covered by
  `NativeMessage.tool-expansion-rename.test.tsx` and, after a real Codex
  bridge restart, by `transcript-paging-live.spec.ts`.
- Anchors for members inside an inner viewport are composite: the transcript
  holds the group frame, the inner viewport puts the member back at its
  on-screen offset (absorbing a clamped transcript). A member the inner list
  has virtualized away (a history page re-filled the group in front of it) is
  asked for with `INNER_SEEK_EVENT` on the inner viewport, for up to 20
  frames; the group scrolls its own list to that entry, and the member is
  then held like a mounted one.

## Live arrivals

With `animateArrivals` (the native tab's `NativeChatShell`), a row a live
update appends, and a call joining a short (plain-body) tool group, grows in
by its real layout height over 300 ms (`data-transcript-arrival`,
`--transcript-arrival-duration`) instead of appearing at full size. As with a
tool-group fold, a follower is pinned to the end on every resize delivery, so
the transcript glides up with the growth rather than jumping a row per
update; growth below a detached reader moves nothing.

- Only a small append counts (`liveArrivals`): the same first key, every
  previous key kept in order, at most `MAX_LIVE_ARRIVALS` (3) new keys.
  History pages, a first fill, rehydration and gap refills, removals and a
  replaced row (the streaming tail renamed, an optimistic prompt replaced by
  its echo) render at once.
- Each arrival animates once, from a layout effect at mount, so it is never
  painted at full size first. One that mounts more than
  `LIVE_ARRIVAL_WINDOW_MS` after its update (the reader was elsewhere), a
  virtualized remount, a hidden pane, reduced motion and a body that already
  scrolls inside its ceiling all render at once.
- The entrance animates `grid-template-rows` 0fr → 1fr, so content still
  streaming into the row is tracked; a 1 px floor keeps Virtuoso from
  measuring an empty row.

## Streaming Markdown

`lib/chat/rich-markdown/incremental-parse.ts` reuses the parsed tree of a
streaming part's completed, provably safe prefix (a line after a blank line,
outside fences, that cannot join the block before it; definitions,
footnotes, raw HTML and carriage returns disable reuse). A tight list (no
blank line between or inside its items) can also be split between two
unindented items: both halves render on their own and their list elements
are joined, after a check against both halves' parse trees, so a long list
with no blank lines re-parses only its last items per update. Item lines with
pipes enclosed in closed backtick spans can offer item boundaries. A failed
join falls back to block boundaries, and item reuse can resume after a safe
block boundary past the failed split. Positions are in
document coordinates and cached nodes are deep-copied per parse; every
transform, the URL policy and sanitisation still run over the whole tree,
and the final non-live render is always a full parse. Equivalence with a full
parse is tested for every streamed prefix of the fixtures.

## Diagnostics

The transcript scroller exposes its controller's content-free counters as
`orkTranscriptScrollDiagnostics()` (`SCROLL_DIAGNOSTICS_PROPERTY`): writes,
library cancellations, operations started and their outcomes, stale
callbacks refused, user interruptions, pause and scroller retirements, growth
pins and operation frames/corrections. Browser specs and the performance
runner read them; nothing else does.

## Known limitations

- Virtuoso 4.18.19's upward-scroll compensation treats a same-count height
  change as growth above the viewport while the last scroll direction was up.
  Growth below a reader landing during their upward wheel animation can
  therefore shift the view by that growth; a settled reader is unaffected
  (browser-tested). Correcting it from outside cannot tell the reader's own
  animated scroll from the library's write (`scrollend` fires more than once
  per wheel gesture), so it is left to a future library patch or migration.
  The patch keeps "up" for up to two frames longer after an upward move that
  ends away from the end (below), which widens this window by those frames.
- Find indexes text parts only (as before); tool entries inside a group are
  not searched, so inner virtualization cannot shift find's pairing.
- Exact reading-line preservation inside a reflowed paragraph is block-level:
  a prose part keeps its top, not a specific word.

## Maintaining the Virtuoso patch

`patches/react-virtuoso@4.18.19.patch` edits `dist/index.mjs`, `dist/index.cjs`
and `dist/index.d.ts`:

- `scrollToIndexSystem` gains a navigation generation and a cancel stream;
  its list-refresh retry and 1200 ms cleanup timer check the generation, so a
  timer queued before cancellation cannot retry or clean up a newer
  navigation. Cancelling a pending index navigation must also publish
  `scrollTargetReached`: a restored snapshot's initial location holds the item
  list at `visibility: hidden` until that signal arrives. Cancelling with no
  pending navigation must not publish it or reveal the list prematurely.
- `followOutputSystem` guards its queued follow (`listRefresh` wait and
  fixed-size frame), its size-increase trap and `scrollIntoViewOnChange` with
  a generation, and exposes `cancelPendingNavigation`, which retires both
  systems at once.
- The state-flags system's scroll direction no longer falls back to "none"
  on a bare 50 ms timer after an upward move that ends away from the end. A
  row that move mounts above the viewport is placed at its estimate and
  measured two frames later (resize delivery waits for an animation frame),
  and upward compensation only runs while the direction is "up". On a busy
  page those frames arrive after 50 ms, so the shrink went uncompensated and
  the reader's place jumped toward the end (flake
  [0793](../tests/flaky-tests/web-ui/0793-live-tool-group-overscan.md)). The
  direction now resets after two frames have also run (or after a second
  without frames), unless the list scrolled again. An upward move that ends
  at the end is the browser clamping a shrinking list, such as a following
  inner group whose appended calls measured shorter; it resets on the timer as
  before, or a follower's own growth would be compensated off the end.
  `ToolGroupFold.spec.ts` (`a reader scrolling up into unmeasured rows keeps
  their place across slow frames`) slows the frames after each scroll; without
  this it failed 13 of 16 runs.
- For 200 ms after a `scrollBy` of its own, Virtuoso keeps the scroll direction
  it had, so that its own write is not taken for the reader's. A reader who
  scrolled down in that time was still "up", and the rows that came into view
  below, measured shorter than estimated, moved the list by what they lost (230
  to 930 px; flake
  [10971](../tests/flaky-tests/aggregate-validation-runs/10971-webkit-transcript-specs-under-host-load.md)).
  The direction cannot simply become "down": the correction itself often mounts
  one more row above, whose own compensation would then be lost (233 px). So the
  patch notes where the reader turned (`orkTurned`: the list offset of the
  viewport's bottom at that moment, with the library's own writes taken off).
  Until the reader moves up again, or scrolls after the 200 ms (and the two frames
  of the next point), only what changes above that row is compensated, and the two
  frames above are owed then too. An upward scroll and a write of the library's
  own are compensated as before.
  A scroll down that takes back exactly the library's write repeats the offset
  last reported, so a repeated offset still counts while a write is outstanding.
  Only an offset that holds such a write gets a pixel of tolerance, for the
  browser's rounding: a slow trackpad's single pixels are a turn too, and end one
  on the way up. A history prepend shifts the noted row by the rows it adds and
  does not end the turn, because the library's write for it starts another
  200 ms; rows removed from the start end it.
  Virtuoso 4.18.28, the newest release on 2027-01-01, has the same 200 ms, and no
  prop or handle method reaches the direction, so neither an upgrade nor the app
  could fix it. `StreamingTranscript.spec.ts` (`after an upward correction stays
  there`) scrolls down inside the 200 ms in both engines, and
  `virtuoso-cancellation.test.tsx` checks both builds.
- Without such a write the direction became "down" as soon as the reader turned,
  and a row their own scroll up had just mounted, still at its estimate, lost its
  compensation: the place was 233 px off. So a turn is also noted for two frames
  after an upward move that ends away from the end (`orkDue`), which is how long
  that row waits to be measured, and a noted turn keeps the direction "up". Only
  what changes above the noted row is compensated, as after a correction, and
  scrolling further down does not extend the two frames. Moving up again ends the
  turn, by however little, and starts two new frames. Otherwise a reader who left
  the end pixel by pixel kept the turn noted there, and nothing that mounted above
  them was compensated. The noted row is never past the last one: with only the
  footer at the viewport's bottom, the last message's growth counted as growth
  above.
  A turn that reaches the end is noted at the top of the list, so nothing is
  compensated. The reader is at the newest message then, and a correction took
  them 232 px off it. Within the 200 ms after a correction that happened before
  this change too (3 of 12 runs).
  `StreamingTranscript.spec.ts` covers the turn (`before the row mounted above is
  measured`) and the return to the end (`at once back to the end`), and
  `virtuoso-cancellation.test.tsx` checks both builds.
- A `scroll` event that finds the list shorter than last measured, with the
  offset at its end, measures the rows before it reports the offset
  (`orkMeasured`). That is a browser clamp: rows mount at an estimate (320 px),
  measure shorter, and the browser moves the offset to the new end at once, but
  dispatches the event before the animation frame in which Virtuoso measures.
  Reading the new offset against the old sizes unmounted the last rows, and the
  late measurement then compensated for the shrink a second time. While a
  transcript opened, a tool group that a reader had just focused or selected text
  in was remounted, which lost both and left the list 800 to 1,100 px above the
  end. In WebKit this window lasted over 100 ms, in Chromium about 15 ms. Away
  from the end nothing is measured early: doing so moved a reader above a folding
  group by 698 px in Chromium (8 of 30 runs).
  `ToolGroupFold.spec.ts` (`taken as a transcript opens`) covers it in both
  engines, and CI's Mobile shell job runs it.
- The list can grow again before that event, when its last message streams, and
  the offset is then no longer at the end. So Virtuoso's own resize delivery,
  which runs between the clamp and the growth, notes the clamped offset and the
  list's own height (`orkDelivered`), and an event at that offset is measured
  first too. Virtuoso would compensate for the net change; `orkShift` corrects
  that to what the rows above lost and the clamp did not already move, so growth
  below never counts. The list's height is used, not the scroller's, because the
  scroller's also holds the footer, whose growth Virtuoso does not compensate
  for. The correction is owed even when the last row grew by exactly what was
  lost and the total did not change. It is therefore applied once, to the first
  list state of that measurement's sizes, in place of the part Virtuoso noted for
  the last clamp, which it does not renew while the height stays the same. A
  measurement can also move the list at once (a follower is pinned to
  the new end), so the event reports the offset read after it. Reporting the
  earlier one made the next clamp look too small, and a follower was moved 272 px
  off the end by a reflow (11 of 120 WebKit runs of a probe). Without the note
  the last row was replaced, with any selection in it, in both engines (flake
  10780). Measuring early makes an opening list pass a second clamped stage, so
  the first version of this patch (#3103) could lose the row at two stages, and
  the library before it at one. `ToolGroupFold.spec.ts` grows the row at both.

The dependency is pinned exactly. [`virtuoso-cancellation.test.tsx`](../../apps/web/src/lib/transcript-scroll/virtuoso-cancellation.test.tsx) exercises
the real patched library (a control run proves the retry and the queued
follow happen; the cancelled run proves they do not), so a version bump that
drops or breaks the patch fails there. Its restored-snapshot control and
cancellation cases require an existing list that starts hidden and becomes
visible on completion or cancellation. The no-pending-navigation case guards
against premature reveal, and the real `useVirtuosoScrollState` activation and
deactivation cases exercise cancellation through the controller while the
initial navigation is pending. Preserve all of these invariants in both runtime
bundles when regenerating the patch. Regenerate with `bun patch
react-virtuoso@<version>`, reapply the same edits, `bun patch --commit`, then
make sure `node_modules/react-virtuoso` is the store symlink again (the edit
copy otherwise shadows it for root tests). A patch change is not in `bun.lock`,
so every other checkout keeps the old patched copy until it runs `bun install`
again, and there the cases that pin the change fail even alone (flake
[10202](../tests/flaky-tests/native-agents-and-transcripts/10202-virtuoso-upward-hold-stale-patched-install.md));
the `patched-dependencies` check reports it in the guard stage, in
`mise run test:files`, and when the cancellation test runs directly. For a
standalone run after a patch change, refresh dependencies with
`mise exec -- bun install` before invoking Bun.

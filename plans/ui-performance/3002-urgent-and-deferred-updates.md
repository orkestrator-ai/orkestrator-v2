---
id: 3002
title: "Urgent and deferred updates: streaming, settle parse, long lists"
phase: 3
plan: "IN-5, IN-6a, IN-6d"
status: not-started
depends_on: [2001, 2007]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Measure first.** After item 2001 has merged, re-run the terminal-latency browser harness's "agent visible" case and item 2007's "type beside a streaming turn" case. Record the echo percentiles and the long-task total. The 2026-11-20 figure predates efficiency item 2004 and item 2001, so it may no longer hold.
- [ ] **Decide.** If the long tasks are gone (state the threshold used), strike IN-5's boxes with the figures and stop there for IN-5.
- [ ] **IN-5.** Record what [efficiency item 3002](../efficiency/3002-react-compiler-decision.md) decided about the React Compiler; if it is applied, measure with it on before adding hand-written scheduling.
- [ ] **IN-5.** Mark the projection's commit as a transition so input events interrupt it. Check what this does to the transcript's scroll-follow, which expects rows and scroll position to commit together.
- [ ] **IN-5.** Try `content-visibility: auto` with a size hint on settled transcript rows and record whether the virtual list's measurements still hold. Drop it if they do not.
- [ ] **IN-6a.** Profile the settle parse on a long answer. If it is a visible hitch, keep the incremental cache across a pause shorter than the settle, and run the final full parse in an idle callback with a deadline.
- [ ] **IN-6d.** Memoise the row components of the four lists. Window a list only if a realistic count (state it) makes its render a long task in the harness.

## Tests

- [ ] With a stream in progress, a keystroke's handler runs before the pending stream commit (a scheduling test with fake timers, or the harness figure).
- [ ] The transcript still follows the bottom during a stream and still stops following when the user scrolls up.
- [ ] A settled answer's rendered output is identical to today's for the existing markdown fixtures.
- [ ] A pause mid-answer does not reset the incremental parse.
- [ ] Changing one Kanban card re-renders that card only.
- [ ] The owning tests of every changed component still pass.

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

- [ ] The before and after figures for the two harness cases are recorded in Notes, with a statement of which boxes the figures justified and which were struck.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. The harness
runs use a loopback model on an isolated `dev:test` profile. Review
preparation runs `mise run test`.

## Notes

None yet.

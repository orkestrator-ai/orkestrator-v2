---
id: 2004
title: "Transcript row identity and per-update passes"
phase: 2
plan: "U-1, U-5, U-7, U-8, R-3"
status: not-started
depends_on: [1004]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** With the Profiler fixture the earlier E12 batch used (or a new one beside it), record commits and rendered-row counts for a streaming turn over a transcript that contains mail, a goal turn, a sub-agent carrier, a background task and an artifact. This item is structural enough to need the baseline.
- [ ] **U-1, source-keyed caches.** Cache the peer-mail, goal-turn and sub-agent presentations in a `WeakMap` keyed on the source row object. Use the existing cached `presentPeerMailRows` in the native tab.
- [ ] **U-1, decorating stages.** Make the four decorating stages (background tasks, pinned agent parts, artifact publication merge, sub-agent request text) return the previous output object when the source row and the decoration inputs are identical.
- [ ] **U-5.** Derive the visible end from the existing `rangeChanged` handler and drop the per-mutation re-observe and measure.
- [ ] **U-7.** Fold adjacent passes over the transcript, and split settled rows from the live tail so settled rows are processed once. Do this after U-1 so the baseline separates the two effects.
- [ ] **U-8.** Add a bounded parsed-markdown lane to `rich-render-cache` (byte and count bounds), keyed on the settled text and render options.
- [ ] **R-3.** Reconcile only the tool rows whose presentation references the event's resource key (or debounce the reconcile); skip store replacement when the reply's revision equals the stored one; select only the hook's own projections with `useShallow`.

## Tests

- [ ] An identity test per derived kind: two projection updates that change only the last row return the same object for every earlier mail, goal, sub-agent, background-task and artifact row.
- [ ] A render-count test: a token batch on the live row does not re-render a settled `MailTile` or `ArtifactPart`.
- [ ] The coordinator list calls `getBoundingClientRect` zero times for a mutation that does not change the range.
- [ ] A row scrolled out and back does not re-parse its markdown; the cache evicts at its byte bound and at its count bound.
- [ ] A change-projection event for one resource issues a tool-presentation request only for rows that reference it; an equal-revision reply keeps the store entry's identity.
- [ ] The live row still updates on every token batch, and a revised earlier row (`revisedMessages`) still re-renders.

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

- [ ] The identity and render-count tests pass.
- [ ] Before and after Profiler figures for the fixture are in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. Follow the
frontend-to-browser cycle on a `dev:test` profile with a fake model: stream a
turn, scroll away and back, switch environment mid-turn and return, reload.
No visual change is intended; show images if anything visible changes. Review
preparation runs `mise run test`.

## Notes

## Work log

---
id: 2001
title: "Composer: unlock at send, one queue row, its own component"
phase: 2
plan: "FB-1, FB-2, IN-1, IN-6b, LZ-8a"
status: not-started
depends_on: [1002]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-07
---

# 2001 · Composer: unlock at send, one queue row, its own component

- **Report:** [FB. Feedback on user actions](../../docs/reports/2026-12-07-ui-responsiveness.md#fb-feedback-on-user-actions) (FB-1, FB-2), [IN. Typing, resizing and streaming](../../docs/reports/2026-12-07-ui-responsiveness.md#in-typing-resizing-and-streaming) (IN-1, IN-6b), [LZ. Lazy features and loading states](../../docs/reports/2026-12-07-ui-responsiveness.md#lz-lazy-features-and-loading-states) (LZ-8a)
- **Depends on:** [1002](1002-acknowledge-actions.md) (shared files)
- **Blocks:** [2004](2004-first-visit-reads.md), [3002](3002-urgent-and-deferred-updates.md)
- **Parallel with:** 2002, 2003, 2005, 2007
- **Size:** M
- **Area:** `apps/web/src/components/native-agent`, `components/chat`, `stores/nativeComposeStore.ts`. Read [`bridges/AGENTS.md`](../../bridges/AGENTS.md) on at-most-once dispatch before changing the send path.

## Goal

After Send the composer is empty and usable at once, a queued message is drawn
once, and a keystroke re-renders the composer and nothing else in the tab.

## Findings covered

| ID | What | Where | Evidence | Payoff |
| --- | --- | --- | --- | --- |
| FB-1 | The optimistic row is placed before the await, but the draft is cleared only on `accepted` or on the transcript echo, and the input is disabled while `isSubmitting`, which clears after the dispatch and a trailing `refresh()`. A test pins this. An existing mechanism that hides a draft "shown in the transcript" applies only to tabs with `beforeSend`. | `apps/web/src/components/native-agent/AgentNativeTab.controller.tsx:2563-2564`, `:2659`, `:2710-2724`, `:2787-2795`, `:2828-2831`, `:2843-2856`, `:4074-4075`, `:4769-4776`; `components/native-agent/sent-prompt-composer.ts:22-27`; `apps/web/src/hooks/useNativeAgentSession.ts:2996`, `:3026`; `components/native-agent/AgentNativeTab.test.tsx:4687-4745` | re-checked (row, clear, lock); traced (the rest) | High |
| FB-2 | A message queued while a turn runs is drawn as a sent row, then removed and redrawn in the queue after the enqueue and a refresh. With auto-steer the input stays locked through the steer and a second refresh. | `AgentNativeTab.controller.tsx:2710`, `:2748-2751`, `:2762-2777`, `:2828-2831`; `apps/web/src/hooks/useNativeAgentSession.ts:3177`, `:3198` | traced | Medium–High |
| IN-1 | The 5,304-line controller subscribes to the whole draft and writes it on every input event, so each keystroke re-renders the controller, the composer, the toolbar and the bodies of the chat shell and list. The `/` and `@` menu highlight and the scroll snapshot live in the same controller. | `AgentNativeTab.controller.tsx:577-579`, `:2881-2886`, `:4587`, `:4672`, `:4708`, `:4738-4742`, `:4803-5011`, `:5101-5121`; `components/chat/NativeChatShell.tsx:223`; `components/chat/VirtualizedMessageList.tsx:413`; `apps/web/src/hooks/useFileMentions.ts:61-62`; `components/native-agent/useNativeCommandComposer.tsx:181` | re-checked (subscription and write); traced (the rest) | High |
| IN-6b | Each input walks the editor's DOM and clones the range before the caret, and the `selectionchange` listener clones it again. Each mounted tab's persistence listener rebuilds about ten Maps over all drafts per store write. | `apps/web/src/components/chat/MentionableInput.tsx:112-131`, `:518`, `:528`, `:555`; `apps/web/src/stores/nativeComposeStore.ts:441-461`, `:496-502` | traced | Low |
| LZ-8a | With no cached projection, an established chat tab opens in the centred "new conversation" layout and the composer jumps to the bottom when history arrives (inferred from the derivations). | `AgentNativeTab.controller.tsx:4076-4079`, `:4541-4547` | traced | Low–Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** Record React Profiler commit counts and durations for typing twenty characters into the composer, once idle and once beside a streaming turn (loopback model), on a `dev:test` profile. This item is not gated on the figure; it is for the record and for 3002.
- [ ] **IN-1.** Move the composer into its own component that subscribes to the draft. The controller reads the text through `getState()` inside its handlers and subscribes only to the booleans it derives from the draft (empty or not, pending or not). Move the `/` and `@` menu highlight state with it.
- [ ] **IN-1.** Keep `AgentNativeTab.controller.tsx` from growing: it is already over the 2,000-line guideline, so the new component and its tests go in their own files.
- [ ] **FB-1.** Use the "shown in the transcript" cover for ordinary sends, so the composer is empty as soon as the optimistic row is placed. Release the input when the dispatch outcome is known, not after the trailing refresh.
- [ ] **FB-1.** Allow typing the next prompt while the first dispatch is in flight; keep one dispatch in flight per tab, so a second Send during that window follows the existing queue rules.
- [ ] **FB-1.** Update the pinning test to the new behaviour and add the rejection case below.
- [ ] **FB-2.** Draw a provisional queue chip under the client's id at once and clear the composer; replace it with the backend's queue row. Run the auto-steer outside the submitting window.
- [ ] **IN-6b.** Compute the caret offset without cloning the range; make the persistence listener compare only its own tab's draft.
- [ ] **LZ-8a.** When a tab has an established session that has not been read yet, use the bottom composer layout with a transcript skeleton, not the centred new-conversation layout. Confirm first, on a profile, that the jump happens as inferred; strike this box with a dated reason if it does not.

## Tests

- [ ] After Send, the composer is empty and enabled before the dispatch resolves, and the optimistic row is in the transcript.
- [ ] A rejected dispatch restores the text to the composer, removes the optimistic row and sends nothing again. If the user typed a new draft meanwhile, neither text is lost.
- [ ] A retry of the same prompt uses the same request id.
- [ ] A second Send while the first is in flight does not start a second concurrent dispatch.
- [ ] A queued message renders once, as a queue chip, before `enqueue` resolves; a failed enqueue restores the text.
- [ ] A keystroke does not re-render `NativeChatShell` or the message list (a render-count test).
- [ ] Held-send, queue-edit and browser-annotation consumption behave as before.
- [ ] A tab with an established, unread session renders the bottom layout.

## Invariants to keep

- A prompt dispatch is at-most-once. The UI never re-sends on its own; a retry is the user's and uses the same request id.
- The draft stays in the store until the dispatch is accepted or echoed, so a reload or a rejection in that window can restore it. Hiding the draft is a view, not a delete.
- The prompt queue is owned by the backend. A provisional chip is replaced by the backend's row or removed.
- Never re-send after an unconfirmed steer (`AgentNativeTab.controller.tsx:2769-2774`).
- Draft persistence stays debounced, and a draft typed during a dispatch is persisted like any other.
- Visual change: before and after images (or key frames) of a send and of a queued message.

## Decisions

1. **FB-1, what the composer does while a dispatch is in flight.**
   - Empty and enabled; a second Send queues (recommended): the user keeps typing, and the at-most-once rule is untouched because only one dispatch runs.
   - Empty but Send disabled until the outcome: simpler. Con: the user can type but not send, which still feels blocked on a slow first dispatch.
   - As today: no risk. Con: the finding stands.
2. **IN-1, how far to split.**
   - Extract the composer and its menus only (recommended): removes the per-keystroke render with the smallest move.
   - Also memoise the chat shell and list: more protection. Con: [efficiency item 3002](../efficiency/3002-react-compiler-decision.md) may make hand memoisation unnecessary; decide after it.

## Done when

- [ ] The Profiler figures are recorded before and after in Notes.
- [ ] The render-count test passes.
- [ ] The send and queue images are in the pull request.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
tests through `mise run test:files`, and `mise run test:browser`. On a
`dev:test` profile with a loopback model: send, send while a turn runs, a
rejected send, reload during a dispatch, and the inactive-environment path
(send, switch away, return). No paid provider call. Review preparation runs
`mise run test`.

## Notes

None yet.

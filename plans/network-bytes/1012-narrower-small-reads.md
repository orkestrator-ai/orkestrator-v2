---
id: 1012
title: "Renderer: three reads ask for less"
phase: 1
plan: "P-8"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 1012 · Renderer: three reads ask for less

- **Report:** [P. Recurring reads and records](../../docs/reports/2026-12-11-network-bytes-review.md#p-recurring-reads-and-records) (P-8)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1001](1001-draft-saves-without-image-previews.md), [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/components/layout/AgentInfoPopover.tsx`, `apps/web/src/lib/store-resource-sync.ts`. Read first: [recurring-work.md](../../docs/architecture/recurring-work.md).

## Goal

Three low-frequency reads stop fetching more than they show.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| P-8 | The agent info popover reads the full projection with messages on each open; a config change triggers several unconditional `get_config` reads; a prompt queue change refetches every queue of the environment. | `apps/web/src/components/layout/AgentInfoPopover.tsx:596-625`; `apps/web/src/lib/store-resource-sync.ts:229-248`, `:305-344` | Not measured | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Give the popover a read without messages, or let it use the state the mounted session already holds.
- [x] Coalesce the `get_config` reads that follow one change into one.
- [x] On a prompt queue change, read the queue the event names.

## Tests

- [x] Opening the popover issues no read that carries transcript messages.
- [x] One config change issues one `get_config`.
- [x] A change to one queue issues one queue read.

## Invariants to keep

- Live events stay incremental hints over authoritative snapshots. A missed event stays detectable (a revision gap, a token mismatch or a reconcile frame) and falls back to a full read.
- Unmount is not cancel: a hidden or inactive view still recovers from an authoritative snapshot when it returns.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] Each of the three surfaces issues the narrower read, shown by request-count tests.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

2026-12-12, build pipeline (branch `network-bytes-fixes-0ab6bb9ae73e-r1`):

- **Drift.** The popover read is now at `AgentInfoPopover.tsx:596-625` as cited
  and reads a whole projection for native, build-stage and reviewer tabs alike.
  The config handler sits at `store-resource-sync.ts:217-249` and the queue
  handler at `:305-335`. A config change is announced once per write and the
  feed coalesces repeats within 50 ms, so on the window's own machine one
  change already cost one store read; the extra reads came from triggers that
  overlap a read in flight (a resync pass and a change, or several changes),
  each of which started its own parallel read. Settings for the window's
  machine use the same store; settings for another machine
  (`RemoteMachineConfig`) keep their own reads and were not changed.
- **Popover.** `get_native_agent_projection`,
  `get_build_pipeline_session_projection` and
  `get_multi_review_reviewer_projection` take an optional `omitMessages`
  (no domain bump: an optional argument an older backend ignores). The
  backend answers the same projection with `messages: []` and without
  `terminalMessages`, `turnBoundaries` and `messageWindow`
  (`native-agent/projection-without-messages.ts`); the cached projection is
  untouched. The panel asks for it only when the store already holds that
  session's projection, and installs every field of the answer except the
  transcript, which stays the one the tab holds. Without a held projection it
  reads in full, as before. Against the test's 50-message projection the
  answer is under a fiftieth of the full one.
- **Config.** The store's config refresh is single-flight: a trigger that
  arrives while a read is out queues one trailing read, which every later
  trigger before it starts shares. One change costs one `get_config`; any
  burst costs two. Reads are sequential, so an older answer cannot overwrite a
  newer one; a read that has not answered within 10 s stops holding triggers
  back, and a generation guard installs only the newest answer.
- **Prompt queue.** Every single-queue write announces `prompt-queue` with
  the queue key as `recordId` (`announceRecord`), including the steer
  reservation in `native-deliveries.ts`. The renderer reads that queue alone
  (`get_prompt_queue`); a bulk removal, two queues coalesced into one change,
  or a resync still reads the environment's whole list. A missed change is a
  revision gap and its resync re-reads every environment, as before.
- **Tests.** `AgentInfoButton.status-read.test.tsx` (the open read carries
  `omitMessages` and the held transcript stays; share state is installed; a
  full read without a held projection), `projection-without-messages.test.ts`
  (handler answer, size, argument check), `store-resource-sync.test.ts` (one
  change, one `get_config`; a read in flight holds later triggers to one
  trailing read; a stalled read is overtaken; one queue change reads one
  queue; two coalesced queues read the environment),
  `prompt-queue-row-writes.test.ts` (writes name their queue, bulk removal
  does not).
- **Not done.** `AgentInfoButton.test.tsx` "formats a reset timestamp in a
  given time zone" fails on this host because its ICU prints
  `Mon, 27 Jul 2026, 09:00` where the test expects `… at 09:00`. It tests
  `formatResetDateTime`, which this change does not touch. The browser scenario suite
  (`mise run test:browser`) was not run in this stage.

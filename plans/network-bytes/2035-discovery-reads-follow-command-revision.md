---
id: 2035
title: "Discovery: skip the bridge's command read while its revision holds"
phase: 2
plan: "B-3"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
---

# 2035 · Discovery: skip the bridge's command read while its revision holds

- **Report:** [B. Backend to bridge](../../docs/reports/2026-12-11-network-bytes-review.md#b-backend-to-bridge) (B-3)
- **Depends on:** none
- **Batch:** backend polls and caches, with [2029](2029-terminal-pr-discovery-batched.md), [2033](2033-change-evidence-pulled-when-it-moves.md), [2034](2034-idle-backoff-for-every-observed-bridge.md), [2036](2036-tools-list-cached-per-scope.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/native-agent/progressive-discovery.ts`, `apps/backend/src/core/http-bridge/catalog.ts`. Read first: [native-agent-commands.md](../../docs/architecture/native-agent-commands.md).

## Goal

For bridges that declare push freshness, the backend re-reads the command catalogue when `commandRevision` moves or the 10-minute floor expires. Unsupported catalogues use the same floor. Claude, Codex and Pi retain their 30-second TTL because their revisions do not cover every catalogue change.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| B-3 | Discovery sections are re-read from the bridge every 30 s with no revision; the state snapshot already carries `commandRevision`. | `apps/backend/src/core/native-agent/progressive-discovery.ts:255-276`; `apps/backend/src/core/http-bridge/catalog.ts:90-95` | Loopback only: a request count | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Skip the commands read for push-fresh catalogues while the snapshot's `commandRevision` still matches and the 10-minute floor has not elapsed.
- [x] Keep the 30-second TTL for providers with incomplete or absent revisions, and use the 10-minute floor for unsupported catalogues.

## Tests

- [x] An unchanged revision causes no commands read.
- [x] A moved revision causes one.
- [x] A bridge with no revision is read at the floor interval.

## Invariants to keep

- A failed read is `stale` or `unavailable`, never a ready empty list.
- Catalogue reads do not touch liveness, hydrate or re-attach.

## Decisions

Use each bridge's declared freshness. The Notes describe the provider-specific scope and why the short TTL remains necessary.

## Done when

- [x] Commands reads for an idle session fall to the floor interval, shown by a test count.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

Re-opened 2026-12-12 against branch `network-bytes-fixes-fef058474588-r1` (after 2034).

**Drift and what the finding missed.** `progressive-discovery.ts:255-276` is now the `read()` switch at about 255-275; its `commands` case calls `catalogs.slashCommands`, which reads the backend's `NativeAgentCommandCatalogueCache` (`command-catalogue.ts`), not the bridge. The bridge request (`http-bridge/catalog.ts:89-95`, `GET /session/:id/commands`) is made only when that cache's entry expires: a flat 30 s TTL. The push path already existed: every state snapshot's `commandRevision` goes to `observeProviderRevision`, which revalidates when it moved. The waste was the TTL re-read while the revision held. But the bridges say on every catalogue answer whether their revision covers every change (`freshness`): only the ACP bridge (Grok, Antigravity) answers `"push"`. Claude, Codex and Pi answer `"ttl"` on purpose (Codex: a template edit is only observed by a rescan; Pi: no inventory push; Claude: change hints are not guaranteed to be seen). Cursor answers `unsupported` (no revision), and was re-read every 30 s too.

**What changed.** A successful read stays fresh for `COMMAND_CATALOGUE_PUSH_FLOOR_MS` (10 min) when the answer is `freshness: "push"` with a revision, or `unsupported`; otherwise for the 30 s TTL, which stays as the unconditional floor for bridges whose revision is incomplete or absent. A moved `commandRevision`, an explicit refresh and a forced dispatch read still re-read at once. Failures keep their own backoff and never become a ready empty list.

**Measurement (test count).** `command-catalogue-freshness.test.ts`: an idle Grok-style session with discovery renewing every 30 s for 30 minutes made 60 bridge reads before and 1 + 3 floor reads after; Cursor's `unsupported` the same. Three of its six tests fail with the old lifetime.

**Tests.** Unchanged revision → no read for 9 minutes; moved revision → exactly one read; no-revision bridge → read every 30 s (11 in 5 minutes); `"ttl"` revision → still every 30 s; idle reads fall to the floor; a failed read keeps the list `stale`.

**Decision.** Honour the bridge's declared `freshness` rather than skip every read whose revision holds. Skipping for Claude, Codex and Pi would hide skills and templates edited on disk until the next floor or an explicit refresh; making them push-complete needs bridge-side watchers, which is outside this ticket. Recorded in the report row (B-3) as partly confirmed.

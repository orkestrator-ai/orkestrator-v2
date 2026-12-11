---
id: 1006
title: "Git: background fetches skip tags"
phase: 1
plan: "X-2"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 1006 · Git: background fetches skip tags

- **Report:** [X. GitHub, git and npm](../../docs/reports/2026-12-11-network-bytes-review.md#x-github-git-and-npm) (X-2)
- **Depends on:** none
- **Batch:** small backend fixes, with [1002](1002-node-summary-rows-without-opening-prompts.md), [1005](1005-pr-batch-contexts-only-when-due.md), [1007](1007-lean-tool-schemas.md), [1008](1008-lean-environment-naming-run.md), [1009](1009-conditional-small-outbound-reads.md), [1013](1013-identity-for-host-bridges.md), [1014](1014-watched-pr-sweep-only-when-notifying.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/backend/src/core/git/background-fetch.ts`, `fetch-scheduler.ts`. Read first: [git-scan-caches.md](../../docs/architecture/git-scan-caches.md).

## Goal

The five-minute background fetch transfers only the ref it needs.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| X-2 | The arguments are `--no-write-fetch-head origin <refspec>` with no `--no-tags`, every 5 min per project home, with or without a client connected. | `apps/backend/src/core/git/background-fetch.ts:52-54` | 70 to 110 B per tag per fetch in the ref advertisement, plus any new tag objects (estimate) | checked for the arguments; tag following not shown empirically |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Show with a real Git fixture whether this refspec form follows tags today.
- [ ] Add `--no-tags` if it does, and confirm every consumer reads only `origin/<ref>`.

## Tests

- [ ] The fetch arguments include `--no-tags`.
- [ ] A fixture remote with a new tag: after a background fetch the tag is absent locally and `origin/<ref>` moved.

## Invariants to keep

- An explicit user fetch still brings tags.
- One fetch per common Git directory; none for immutable baselines.

## Decisions

1. **The interval for project homes no client asked about.**
   - **Keep 5 min (recommended)**. Pros: no behaviour change beyond tags. Cons: idle homes keep fetching.
   - Lengthen it for scans nobody requested. Pros: fewer fetches on an idle host. Cons: a branch list can be staler when a client returns; needs a budget decision.

## Done when

- [ ] A background fetch creates no tag refs.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.

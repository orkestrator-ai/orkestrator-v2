---
id: 1006
title: "Git: background fetches skip tags"
phase: 1
plan: "X-2"
status: done
depends_on: []
blocked_by: ""
owner: ""
branch: "network-bytes-fixes-fef058474588-r1"
pr: "pull request from branch network-bytes-fixes-fef058474588-r1 (opened by the build pipeline)"
updated: 2026-12-12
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Show with a real Git fixture whether this refspec form follows tags today.
- [x] Add `--no-tags` if it does, and confirm every consumer reads only `origin/<ref>`.

## Tests

- [x] The fetch arguments include `--no-tags`.
- [x] A fixture remote with a new tag: after a background fetch the tag is absent locally and `origin/<ref>` moved.

## Invariants to keep

- An explicit user fetch still brings tags.
- One fetch per common Git directory; none for immutable baselines.

## Decisions

1. **The interval for project homes no client asked about.**
   - **Keep 5 min (recommended)**. Pros: no behaviour change beyond tags. Cons: idle homes keep fetching.
   - Lengthen it for scans nobody requested. Pros: fewer fetches on an idle host. Cons: a branch list can be staler when a client returns; needs a budget decision.

## Done when

- [x] A background fetch creates no tag refs.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. No scenario suite applies. Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

- **2026-12-12, drift.** `backgroundFetchArgs` is now at `apps/backend/src/core/git/background-fetch.ts:51-53` (same arguments). The same background form is also used by the container fetch script (`commands/files.ts`, `buildContainerFetchScript`, which builds its own command line from `NO_WRITE_FETCH_HEAD` and `backgroundFetchRefspec`) and by the project's base-branch fetch for a launch (`project-git-service.ts`, `baseBranchTip`). The project refresh a user asks for (`ProjectGitService.fetch`) uses neither and is unchanged.
- **Tag following shown.** With git 2.56 a fetch of `--no-write-fetch-head origin +refs/heads/main:refs/remotes/origin/main` into a clone created both a lightweight and an annotated tag that pointed into the new history; the same fetch with `--no-tags` created none. So the finding holds.
- **Consumers.** No backend code reads a tag after a background fetch: the scheduler, the container script and `baseBranchTip` resolve only `refs/remotes/origin/<ref>` (or the fetched commit by name). `git grep "refs/tags"` finds no backend consumer.
- **What changed.** `NO_TAGS` (`--no-tags`) joins `NO_WRITE_FETCH_HEAD` in `backgroundFetchArgs`, the container fetch script and `baseBranchTip`'s fetch. A plain user fetch still follows tags (asserted in the new test).
- **Decision.** Kept the 5 min interval, as recommended.
- **Tests.** `git/background-fetch.test.ts`: the argument pin includes `--no-tags`, and "a background fetch moves origin/<ref> and creates no tag refs" against a real bare remote with new lightweight, annotated and tip tags (scheduler and `baseBranchTip`; a following plain `git fetch` does bring them). `containers/git-fetch-git.test.ts` pins the container script's flags.
- **Doc.** `docs/architecture/recurring-work.md` rows B05 and F02.
- **2026-12-12, follow-up.** `apps/backend/tests/git-fetch-scheduler.test.ts` pinned the old fetch arguments and was missed by the first commit (the branch-wide `mise run test:changed` found it). A second 1006 commit adds `--no-tags` to its expected refspec; the file passes through `mise run test:files`.

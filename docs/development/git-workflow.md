# Git workflow

Status: Living — merging `main` into a branch and the repository's merge drivers.

The pull request policy (never push to or merge into `main`) is in the root
`AGENTS.md`. Conflicts that are only in documentation have their own validation
rule in the testing guide
([Documentation-only merge-conflict resolution](testing-guide.md#documentation-only-merge-conflict-resolution)).

## Merging `main` into a branch

- Compare and merge with `origin/main` after `git fetch origin`, never a local
  `main`: it is usually stale, so `main..HEAD` lists commits that are already
  merged.
- Register the repository's merge drivers once per clone before you merge or
  rebase: run `mise run git:merge-drivers` from a trusted checkout
  (`mise run setup` also registers them when missing). The clone keeps the
  bundled drivers in its common Git directory. To replace the bundle, run
  `mise run git:merge-drivers -- --refresh` from a trusted checkout. Through
  `.gitattributes` they merge the folder indexes under `docs/todo/` and
  `docs/tests/flaky-tests/` row by row (rows both sides added are kept and
  ranks renumbered) and the contract manifest entry by entry (totals
  recomputed). With them registered, two branches that both add to-dos,
  flake cases or commands merge without hand edits; never recount an index or
  hand-merge the manifest. After a merge that touched
  `packages/protocol/contracts/`, run `mise run contract:check`, and
  `mise run contract:manifest` if it reports drift.
- GitHub does not run merge drivers, so a pull request can still show a
  conflict on those files. Merge `origin/main` locally with the drivers
  registered, commit and push.
- Before opening a pull request, fetch again: if `origin/main` moved and
  a merge simulation with custom drivers disabled reports conflicts, merge
  and resolve them first. A temporary bare Git directory that shares only
  the checkout’s object database keeps local drivers out of the simulation.
  Never open a pull request that conflicts with `origin/main`.

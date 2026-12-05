---
id: 2007
title: "CI caches, job gating and build cache keys"
phase: 2
plan: "V-3, V-4, V-5, V-6"
status: not-started
depends_on: [1005]
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
---

# 2007 · CI caches, job gating and build cache keys

- **Report:** [V. Validation, CI and build](../../docs/reports/2026-12-05-efficiency.md#v-validation-ci-and-build) (V-3 to V-6)
- **Depends on:** [1005](1005-validation-plan-and-tooling.md) (V-9 changes what `build` depends on, which V-6's inputs build on; both edit `turbo.json` and `mise.toml`)
- **Blocks:** nothing
- **Parallel with:** every item except 1005 and 3004
- **Size:** S–M
- **Area:** `.github/workflows/ci.yml`, `turbo.json`, bridge build scripts

## Goal

A CI run does not rebuild what an earlier run built, does not run jobs that
cannot be affected by the change, and a test-only edit does not invalidate
build caches. There were 859 first-parent commits on `main` in the 30 days
before the review.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| V-3 | CI restores no Turbo or dependency cache (cache steps exist only for Playwright and APT); one run builds the backend bundle three times and runs `bun install` eleven times. The testing guide says CI still needs a restored local cache or remote caching. | `.github/workflows/ci.yml:36`, `:65`, `:97`, `:131-143`, `:179`, `:192`, `:235`, `:298`, `:321`, `:362`; `turbo.json:8-11`; `packages/cli/scripts/build.ts:51-58`; `docs/development/testing-guide.md:2222-2223` | traced; minutes unmeasured | Medium |
| V-4 | Six of eleven CI jobs are narrow-purpose and run on every change, documentation-only ones included (the workflow has no `paths` filter). | `.github/workflows/ci.yml:3-9`, `:21-74`, `:76-214`, `:303-324` | traced | Medium |
| V-5 | Every Pi or Cursor bridge build re-copies its vendored `node_modules` (188 MB and 41 MB on the review host) and Turbo stores the whole `dist` as the artifact. | `bridges/pi-bridge/package.json:8`; `bridges/pi-bridge/scripts/vendor.ts:104-112`; `bridges/cursor-bridge/package.json:8`; `turbo.json:4-5`, `:8-11` | traced; sizes measured | Medium |
| V-6 | Build cache keys include test files (no `inputs` narrowing). No Turbo dry run was made to confirm the hash behaviour. | `turbo.json:8-17`; `packages/cli/turbo.json:5-31` | traced | Medium |

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline.** From recent runs on `main` (`gh run list`, `gh run view --json jobs`), record per-job durations for five runs. This is read-only use of GitHub and needs no settings change.
- [ ] **V-6, confirm.** Run `bunx turbo run build --dry=json` before and after touching one test file in a bundle-only package, and record whether the hash moves. Drop the finding with a dated reason if it does not.
- [ ] **V-3.** Restore and save Turbo's local cache (`.turbo` or the configured cache directory) keyed on `bun.lock` plus a rolling suffix, and cache Bun's install cache keyed on the lockfiles. Test tasks stay uncached.
- [ ] **V-4.** Add a first "changes" job that computes path flags, and gate the six narrow jobs on them with `if:`. The required `test` gate must still report on every pull request, skipped jobs included.
- [ ] **V-5.** Make vendoring its own Turbo task keyed on the bridge's manifest and the lockfile, with the vendored directory as its output, so a source-only bridge edit does not re-copy it.
- [ ] **V-6.** Exclude test files from the `inputs` of bundle-only build tasks.
- [ ] Record per-job durations for the first five runs after the change.

## Tests

- [ ] `tests/unit/ci-workflows.test.ts` passes, and gains a case that the required gate job has no path condition.
- [ ] `tests/unit/bridge-packaging.test.ts` passes: every bridge that builds is still in `build.extraResources`, and a packaged Pi and Cursor bridge still contain their vendored modules.
- [ ] A second local `mise run build` after a test-only edit is a full Turbo cache hit for bundle-only packages.
- [ ] A documentation-only pull request skips the six narrow jobs and still gets a passing `test` gate (observe on the item's own pull request, or a throwaway one).

## Invariants to keep

- Do not change GitHub repository settings, branch protection or rulesets. If a path-gated job is listed as a required check, stop and ask: making a required job skippable is the maintainer's decision.
- The "Container live qualification" workflow keeps its own path rules and is not touched here.
- Caches must not carry secrets: cache only build outputs and package stores, never `.env` files or credential directories.
- Worker counts stay outside the Turbo hash.
- Regenerate lockfiles only with the pinned Bun, and do not hand-edit them.

## Decisions

1. **V-3, local cache restore or remote caching.**
   - `actions/cache` for Turbo's local cache (recommended): no new service, no account, no secret.
   - Turbo remote caching: shared with developer machines. Con: needs an account and a token, which is an outward-facing setup the user must approve.
2. **V-4, how skipped jobs satisfy the gate.**
   - The gate job depends on all jobs and treats `skipped` as success (recommended): one required check, always reported.
   - Workflow-level `paths` filters: simplest. Con: a required check that never starts leaves a pull request waiting.
3. **V-5, where vendored modules live.**
   - A separate Turbo task with its own output (recommended): cached once per lockfile.
   - Vendor at package time only, not at build time: fastest dev loop. Con: `dev:test` runs bridges from `dist` and needs the modules there.

## Done when

- [ ] Before and after per-job durations are in Notes.
- [ ] A documentation-only change skips the narrow jobs.
- [ ] V-6 is fixed or dropped with the dry-run evidence.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`tests/unit/ci-workflows.test.ts`, `tests/unit/bridge-packaging.test.ts`, and
`mise run build`. Review preparation runs `mise run test`. The workflow
changes prove themselves on the pull request's own CI run.

## Needs live evidence or user approval

- If any narrow job is a required check, changing it needs the maintainer.
- Remote caching (Decision 1, second option) needs the user's approval and an account.

## Notes

## Work log

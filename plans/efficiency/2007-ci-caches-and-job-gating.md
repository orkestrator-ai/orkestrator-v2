---
id: 2007
title: "CI caches, job gating and build cache keys"
phase: 2
plan: "V-3, V-4, V-5, V-6"
status: done
depends_on: [1005]
blocked_by: ""
owner: claude (build pipeline)
branch: 2007-ci-cache-optimization-fd80a45dfdfe-r1
pr: ""
updated: 2026-12-06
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
cannot be affected by the change, and bundle-only build tasks exclude test
files from their cache inputs. There were 859 first-parent commits on `main`
in the 30 days before the review.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| V-3 | CI restores no Turbo or dependency cache (cache steps exist only for Playwright and APT); one run builds the backend bundle three times and runs `bun install` eleven times. The testing guide says CI still needs a restored local cache or remote caching. | `.github/workflows/ci.yml:36`, `:65`, `:97`, `:131-143`, `:179`, `:192`, `:235`, `:298`, `:321`, `:362`; `turbo.json:8-11`; `packages/cli/scripts/build.ts:51-58`; `docs/development/testing-guide.md:2222-2223` | traced; minutes unmeasured | Medium |
| V-4 | Six of eleven CI jobs are narrow-purpose and run on every change, documentation-only ones included (the workflow has no `paths` filter). | `.github/workflows/ci.yml:3-9`, `:21-74`, `:76-214`, `:303-324` | traced | Medium |
| V-5 | Every Pi or Cursor bridge build re-copies its vendored `node_modules` (188 MB and 41 MB on the review host) and Turbo stores the whole `dist` as the artifact. | `bridges/pi-bridge/package.json:8`; `bridges/pi-bridge/scripts/vendor.ts:104-112`; `bridges/cursor-bridge/package.json:8`; `turbo.json:4-5`, `:8-11` | traced; sizes measured | Medium |
| V-6 | Build cache keys include test files (no `inputs` narrowing). No Turbo dry run was made to confirm the hash behaviour. | `turbo.json:8-17`; `packages/cli/turbo.json:5-31` | traced | Medium |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline.** From recent runs on `main` (`gh run list`, `gh run view --json jobs`), record per-job durations for five runs. This is read-only use of GitHub and needs no settings change.
- [x] **V-6, confirm.** Run `bunx turbo run build --dry=json` before and after touching one test file in a bundle-only package, and record whether the hash moves. Drop the finding with a dated reason if it does not.
- [x] **V-3.** Restore and save Turbo's local cache (`.turbo` or the configured cache directory) keyed on `bun.lock` plus a rolling suffix, and cache Bun's install cache keyed on the lockfiles. Test tasks stay uncached.
- [x] **V-4.** Add a first "changes" job that computes path flags, and gate the six narrow jobs on them with `if:`. The required `test` gate must still report on every pull request, skipped jobs included.
- [x] **V-5.** Make vendoring its own Turbo task keyed on the bridge's manifest and the lockfile, with the vendored directory as its output, so a source-only bridge edit does not re-copy it.
- [x] **V-6.** Exclude test files from the `inputs` of bundle-only build tasks.
- [ ] ~~Record per-job durations for the first five runs after the change.~~ Struck 2026-12-06: open. These runs exist only once the pull request has CI runs and the change is on `main`; an agent in the build pipeline cannot observe them. Left open for the maintainer in Notes ("After the change").

## Tests

- [x] `tests/unit/ci-workflows.test.ts` passes, and gains a case that the required gate job has no path condition.
- [x] `tests/unit/bridge-packaging.test.ts` passes: every bridge that builds is still in `build.extraResources`, and a packaged Pi and Cursor bridge still contain their vendored modules.
- [ ] ~~A second local `mise run build` after a test-only edit is a full Turbo cache hit for bundle-only packages.~~ Struck 2026-12-06: open for a fresh cache. The measured replay reused a pre-existing empty-stamp entry, and `mise run build` does not cover Cursor or the CLI. The dry runs confirm that test-file inputs leave bundle hashes stable when the build stamp is held fixed (see Notes, "V-6 dry runs" and "Build replay").
- [ ] ~~A documentation-only pull request skips the six narrow jobs and still gets a passing `test` gate (observe on the item's own pull request, or a throwaway one).~~ Struck 2026-12-06: open. This pull request touches CI, so its own run runs every job, and the ticket forbids throwaway pull requests. The gate logic is covered by `tests/unit/ci-workflows.test.ts` (a documentation-only change sets every flag false, and the gate passes with the six runs skipped); the live observation is left open for the maintainer in Notes.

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

- [ ] ~~Before and after per-job durations are in Notes.~~ Struck 2026-12-06: the before half is in Notes ("Baseline"); the after half needs CI runs after the change and is open in Notes ("After the change").
- [ ] ~~A documentation-only change skips the narrow jobs.~~ Struck 2026-12-06: open until observed on a documentation-only pull request after this merges; covered by the `ci-workflows` cases until then (see Notes).
- [x] V-6 is fixed or dropped with the dry-run evidence. Fixed: build `inputs` exclude test files; see Notes ("V-6 dry runs" and "Build replay").

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`,
`tests/unit/ci-workflows.test.ts`, `tests/unit/bridge-packaging.test.ts`, and
`mise run build`. Review preparation runs `mise run test`. The workflow
changes prove themselves on the pull request's own CI run.

## Needs live evidence or user approval

- If any narrow job is a required check, changing it needs the maintainer.
- Remote caching (Decision 1, second option) needs the user's approval and an account.

## Notes

### Drift (re-checked 2026-12-06 against `643275169`)

- **V-3.** Confirmed. Before this change `.github/workflows/ci.yml` had cache
  steps only for Playwright and APT, and `bun install --frozen-lockfile` in 7
  job definitions, 11 job runs (`worker-context` 1, parity 2, mobile 2, lint 1,
  typecheck 1, Windows 1, shards 3). The cited install lines sat at `:36`,
  `:65`, `:97`, `:235`, `:298`, `:321`, `:362` as the report says; `turbo.json`
  `:8-11` was the plain `build` task; `testing-guide.md:2222-2223` said CI still
  needs a restored cache. The "backend bundle three times" count was not
  re-counted.
- **V-4.** Confirmed: no `paths` filter. The workflow had 8 job definitions and
  12 check runs (the report's "eleven" did not count the `test` gate); the six
  narrow runs are the preview worker context (1), its parity hosts (2), the
  mobile shell (2) and the Windows Claude hook-only qualification (1).
- **V-5.** Confirmed: `bridges/pi-bridge/package.json:8` and
  `bridges/cursor-bridge/package.json:8` ran the package's `vendor` script inside `build`;
  `stageRuntimeClosure` deletes and recopies the tree (`vendor.ts:105-113`,
  one line off the citation). Measured on beelink2: Pi 190 MB (22,598 entries,
  451 symlinks), Cursor 47 MB (1,529 entries); the report had 188 MB and 41 MB.
- **V-6.** Confirmed by the dry run below. Cited lines matched.

### Required checks (read-only, 2026-12-06)

`gh api repos/orkestrator-ai/orkestrator-v2/branches/main/protection` answers
404 "Branch not protected", and `/rulesets` and `/rules/branches/main` are
empty: no check is required today, so no narrow job is a required check. The
prepared ruleset in
[0030](../../docs/todo/cross-cutting/0030-test-suite-and-ci-health.md) (declined
for now on 2026-11-26) names `bun fmt and oxlint`, `Typecheck` and
`Unit and integration tests`; none of them is path-gated. Nothing was changed on
GitHub.

### Baseline (before the change)

Per-job wall time in minutes for the five most recent completed CI runs on
`main` that ran every job (`gh run list --workflow ci.yml --branch main`,
`gh run view --json jobs`, 2026-12-06; the nine newer runs were cancelled by
later pushes). `Tests (backend)` failed on all five, so the gate failed too.

| Job | [cd59fada5](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/47566221922) 2026-12-05 | [6c04a7431](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/47369288569) 2026-12-04 | [86da4efd9](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/47312535488) 2026-12-04 | [3fdb3c457](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/47307378004) 2026-12-04 | [d7ffd11cd](https://github.com/orkestrator-ai/orkestrator-v2/actions/runs/47241739439) 2026-12-04 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Claude hook-only qualification (Windows) | 1.3 | 1.6 | 2.2 | 2.1 | 6.4 |
| Mobile shell (chromium) | 1.9 | 2.4 | 2.1 | 2.4 | 3.5 |
| Mobile shell (webkit) | 3.1 | 3.7 | 2.9 | 2.7 | 10.2 |
| Preview worker staging parity (macos-15) | 0.5 | 0.6 | 0.6 | 0.7 | 0.9 |
| Preview worker staging parity (ubuntu-24.04-arm) | 0.2 | 0.2 | 0.3 | 0.3 | 0.3 |
| Stage preview worker context (Linux x64) | 0.4 | 0.5 | 0.5 | 0.5 | 1.3 |
| Tests (backend) | 17.6 (failure) | 21.9 (failure) | 18.6 (failure) | 21.2 (failure) | 23.1 (failure) |
| Tests (root-bridges) | 7.2 | 7.2 | 7.8 | 8.7 | 12.2 |
| Tests (workspace) | 12.6 | 16.1 | 11.6 | 13.6 | 16.4 |
| Typecheck | 0.9 | 0.9 | 0.7 | 0.9 | 6.6 |
| Unit and integration tests | 0.0 (failure) | 0.1 (failure) | 0.1 (failure) | 0.1 (failure) | 0.1 (failure) |
| bun fmt and oxlint | 0.7 | 0.9 | 1.0 | 0.9 | 0.7 |

Step times from run 47566221922: `bun install` took 4-7 s on Linux x64 and
arm64, 13 s on macOS and 47 s on Windows; the test step took 1,017 s
(backend), 712 s (workspace) and 353 s (root-bridges); `mise run typecheck`
took 31 s.

### After the change

Open (2026-12-06). Per-job durations for the first five CI runs after the
change, and a documentation-only pull request showing the six narrow runs
skipped with a green `Unit and integration tests`, can only be read from CI
once this pull request has run and merged. Record them here with
`gh run view --json jobs`. Inspect the install and Turbo cache steps in the
run logs for a successful save on a cold run and a restore on a later run
with the same lockfiles. Watch in particular whether restoring Bun's install
cache on Linux is slower than the 4-7 s network install it replaces (the cache
pays off most on Windows and macOS); if it is, gate the install cache to those
hosts in the shared cache steps in [ci.yml](../../.github/workflows/ci.yml).

### V-6 dry runs

`bunx turbo run build --dry=json`, 2026-12-06, before the change: appending a
comment to `bridges/codex-bridge/src/app-server-http.test.ts` moved
`codex-bridge#build` (`feea56660e36fca1` → `340c8f09faa2b959`) and
`orkestrator#build` (`c7aaf8c27f620c9b` → `4219ded8e8254fec`). After the
change, the same edit and test-only edits in `packages/cli/tests/`,
`apps/backend/src/` and `bridges/pi-bridge/src/` left every build hash
unchanged, while a source edit (`bridges/codex-bridge/src/index.ts`) still moved
them. With fresh test-only edits in Pi, Cursor and the CLI,
`bunx turbo run build` (all 18 tasks) and the `mise run build` graph (8 tasks)
were full Turbo cache hits.

The cache-hit measurements above held build provenance fixed. A normal
clean-to-dirty edit changes `ORKESTRATOR_BUILD_COMMIT` from HEAD to an empty
value, because `scripts/build-commit.ts` prints a commit only for a clean
tree. The backend and the CLI hash that value, and the desktop build depends
on the backend build. Preserving accurate commit provenance takes priority;
see "Build replay" for what this means in practice.

Separately, `mise run build` builds the desktop
app, whose `build` depends on its `typecheck`, which depends on the backend's
`typecheck` through `^typecheck`. A backend test-only edit therefore reruns
`@orkestrator/backend#typecheck` (correctly: it checks tests) and with it
`@orkestrator/desktop#typecheck` and `#build`; `@orkestrator/backend#build`
itself is a hit when the build stamp is fixed. Likewise
`@orkestrator/protocol#build` has no script but depends on the protocol
`typecheck`, so a protocol test edit still moves every dependent build. Neither package is bundle-only. Narrowing those typecheck
dependencies is a typecheck-graph change outside this item.

### Build replay (2026-12-06, `afb18f741`)

Run on beelink2 from a clean worktree, through the real `mise` tasks (which
export the build stamp), each test edit appending a random comment so its
content had never been hashed before; the edits were reverted afterwards.

| Step | Tree | Turbo result |
| --- | --- | --- |
| `mise run build`, twice | clean | 6/8, then 8/8 cached |
| Edit `bridges/cursor-bridge/src/agent-session.test.ts`, `mise run build` | dirty | 8/8 cached |
| A second edit to the same file, `mise run build` | dirty | 8/8 cached |
| `mise run build:all`, twice | clean | 17/18, then 18/18 cached |
| Edit `bridges/cursor-bridge/src/agent-session.test.ts`, `mise run build:all` | dirty | 18/18 cached |
| Also edit `packages/cli/tests/attention-ticket-mail-command.test.ts`, `mise run build:all` | dirty | 18/18 cached |

`mise run build` builds only the desktop graph (protocol, toolchain, web,
backend, desktop), so the bridges and the CLI are measured through
`build:all`, which builds every package with the same stamp. Every bundle-only
build (the five bridges, Pi and Cursor `vendor`, the CLI) replayed from the
cache after a test-only edit.

The tasks that hash the build stamp (backend, CLI, and the desktop through the
backend) hit on the clean-to-dirty step because the cache already held an
entry for this tree's source with an empty stamp. The first time a tree at a
new commit becomes dirty, they build once under the empty stamp and replay
from then on. That rebuild follows from any edit, a documentation edit
included, because it records that the build no longer matches a commit; it is
not a test file entering the cache key, which is what V-6 removes.

### V-5 measurement

On beelink2 after the change: a source-only edit to `bridges/pi-bridge/src/index.ts`
and `bridges/cursor-bridge/src/index.ts`, then
`bunx turbo run build --filter=pi-bridge --filter=cursor-bridge`, reported both
`vendor` tasks as cache hits and took 0.5 s; the vendored files' modification
times did not change. With `dist/node_modules` deleted, the same command
restored both trees from the cache identical to the originals (file types,
paths and symlink targets compared with `find -printf`). An unpacked Linux
package (`bunx electron-builder --linux dir`, output removed afterwards)
contained `resources/pi-bridge/dist/node_modules` (22,598 entries, 451 links,
190 MB) and `resources/cursor-bridge/dist/node_modules` (1,529 entries, 47 MB,
with `@cursor/sdk-linux-x64`).

### Other notes

- **Delivery.** Use `2007-ci-cache-optimization-fd80a45dfdfe-r1` as the pull
  request head and include 2007 in the title, for example
  `perf(ci): 2007 CI caches, job gating and build cache keys`.
- **Pre-existing failures on the base commit, not caused here.**
  `mise run typecheck` fails in `acp-bridge` and `cursor-bridge` on
  `packages/protocol/src/node/command-capture.ts:646`
  (`Promise.withResolvers` with `lib: ES2022`), last changed by #2648 and still
  present on `origin/main`; `mise run guards` fails `source-guards`
  (`apps/web/src/components/kanban/TicketSyncStrip.tsx` baseline 1, now 0) and
  `dom-absence` (`apps/web/src/components/layout/AgentInfoButton.test.tsx`).
  None of those files is touched by this item.
- **Claude bridge vendoring** still runs inside its `build` script. It copies
  one package (the finding names Pi and Cursor only); it can take the same
  `vendor` task later if its copy shows up in a profile.
- **Container live qualification.** `docker/Dockerfile` changed (the Pi and
  Cursor `RUN` lines now also run each bridge's `vendor` script), so that workflow runs on
  this pull request; it was not touched. A red run needs a green rerun or a
  recorded reason before merge.

## Work log

- 2026-12-06, build pipeline: re-checked the cited sites, read branch
  protection and rulesets (none), recorded the five-run baseline and the V-6
  dry run. V-3: the CI workflow restores and saves Bun's install cache (exact
  key per host and lockfile pair), now through shared steps in
  [ci.yml](../../.github/workflows/ci.yml); the typecheck job and
  the backend and workspace shards restore `.turbo/cache` (lockfile hash plus a
  per-run suffix), prune it to the entries their Turbo run summaries name
  (`scripts/ci-turbo-cache-prune.ts`) and save it; the `test` Turbo task is now
  `"cache": false` like the other test tasks. V-4: a `changes` job computes
  path flags (`scripts/ci-changes.ts`) and gates the six narrow runs; the `test`
  gate needs every job, has no path condition, and passes a job only on
  success or a skip its flag explains. V-5: Pi and Cursor `vendor` is its own
  Turbo task (`bridges/{pi,cursor}-bridge/turbo.json`), the build depends on
  it and leaves `dist/node_modules` to it; the Dockerfile and
  `scripts/qa-capabilities-leaf-launch.ts` run the bridge's `vendor` script
  after building it directly. V-6: build `inputs` leave out test files in the root
  `turbo.json` (inherited by every package `build`), the backend's build and
  the CLI's explicit list. Tests added to `tests/unit/ci-workflows.test.ts`
  and `tests/unit/bridge-packaging.test.ts`; the testing guide's CI and Turbo
  cache sections updated.
- 2026-12-06, rework: measured the local build replay from a clean tree
  (Notes, "Build replay"): `mise run build` and `mise run build:all` were full
  Turbo cache hits after test-only edits in the Cursor bridge and the CLI,
  across the clean-to-dirty transition. Ticked the replay Tests box and the
  V-6 Done-when box on that evidence, and recorded the build stamp's one-off
  rebuild per commit as provenance rather than a test input.
- 2026-12-06, review fixes: include the browser fixture's backend dependency
  in the mobile-shell paths, request Turbo summaries explicitly in cache-enabled
  shards, and save a cache only after a successful prune with retained entries.
  Reopened full replay with a fresh cache and added the item ID to the delivery branch.

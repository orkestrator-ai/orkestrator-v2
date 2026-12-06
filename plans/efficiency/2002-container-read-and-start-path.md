---
id: 2002
title: "Container sessions: read path and start path"
phase: 2
plan: "T-1, T-3, T-4, D-1, D-6, D-7, D-8, D-11"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline 24a610e07c41"
branch: "container-start-path-24a610e07c41-r1"
pr: ""
updated: 2026-12-06
---

# 2002 · Container sessions: read path and start path

- **Report:** [T. Native-agent transcript pipeline](../../docs/reports/2026-12-05-efficiency.md#t-native-agent-transcript-pipeline) (T-1, T-3, T-4), [D. Desktop startup, toolchain, containers and CLI](../../docs/reports/2026-12-05-efficiency.md#d-desktop-startup-toolchain-containers-and-cli) (D-1, D-6, D-7, D-8, D-11)
- **Depends on:** none
- **Blocks:** [2005](2005-pipeline-and-observer-reads.md) (shares `push/native-session-push-topic.ts` and `native-agent/session-operations.ts`)
- **Parallel with:** 1001–1005, 2001, 2003, 2004, 2006–2009, 3001
- **Size:** M
- **Area:** backend native agent and containers, `docker/`. Read [`bridges/AGENTS.md`](../../bridges/AGENTS.md), [`docker/AGENTS.md`](../../docker/AGENTS.md) and [`docs/architecture/container-lifecycle.md`](../../docs/architecture/container-lifecycle.md) first.

## Goal

Reading a container session's transcript or state does not spawn Docker
processes, and starting a container does not wait on steps that could run
together or not at all.

## Findings covered

| ID | What | Where | Evidence | Impact |
| --- | --- | --- | --- | --- |
| T-1 | Every transcript or state read of a container session re-runs the whole bridge start command: several `docker exec` calls, a `docker port`, two HTTP probes and config reads. The 2 s healthy-reuse window applies only to local bridges. Two reads per live-update round; the push observer reads as often as every 150 ms while a turn streams. The number of spawns per resolution was not counted. | `apps/backend/src/core/native-agent/provider-registry.ts:115-147`; `native-agent/service.ts:1070-1118`; `commands/registry-servers.ts:265-286`; `commands/containers.ts:919`, `:1004-1018`; `agent-accounts/containers.ts:1376`, `:1731`; `local-server-runtime.ts:69-76` | re-checked (mechanism); size unmeasured | High |
| T-3 | Each composer control change does two full 513-row projection reads; with T-1 a container change also runs three start commands. | `native-agent/session-operations.ts:732-738`, `:845`; `native-agent/full-projection.ts:247-253`, `:451-496`; `http-bridge/provider.ts:645`, `:759` | traced | Medium–Low |
| T-4 | The push observer ignores which part a bridge hint named, so a transcript-only hint also runs a full state read, and the reverse. | `push/native-session-push-topic.ts:353-383`, `:481-551` | traced | Low–Medium |
| D-1 | Starting an existing container makes about ten serial Docker calls plus a throwaway helper container to read marker files; five independent post-ready groups run in series. The warm-start benchmark covers only gateway to ready. | `commands/environment.ts:1552-1608`, `:1824-1840`; `containers/storage.ts:264-343`; `agent-accounts/containers.ts:485`, `:1537`; `commands/files.ts:2638-2650`; `apps/backend/tests/container-benchmarks.test.ts:107-132` | traced | Medium |
| D-6 | The egress gateway's firewall boot starts only after the runtime container is fully created; entries load with one `ipset add` process each. | `commands/containers.ts:583`, `:709`, `:725`; `egress-gateway.ts:436`, `:445`; `docker/init-firewall.sh:246-248`, `:388-423`; `docker/firewall-domains.sh:313-378` | traced | Medium |
| D-7 | Every container boot runs a system-wide `sync` and four version probes before it reports `ready`. | `docker/entrypoint.sh:1419-1420`, `:1706-1715` | re-checked | Low–Medium |
| D-8 | A restricted create or start waits on a live `api.github.com/meta` fetch (15 s abort) whenever the seed is over an hour old, though the firewall accepts a seed up to a day old. | `git/github-ranges-cache.ts:48-54`, `:212-240`; awaited at `commands/containers.ts:709` | traced | Low–Medium |
| D-11 | The bridge image layers ship each bridge's sources and tests, not only `dist` (about 15 MB). | `docker/Dockerfile:475-479` | traced | Low |

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] **Baseline, read path.** Add a spawn-count seam on container connection resolution and a harness workload (or a focused test) that counts Docker process spawns and HTTP probes per progressive read of a container session. Record the count before changing anything.
- [x] **T-1.** Remember the last fully checked `{hostPort, authToken}` per `agent:container` and return it without Docker calls for a short window. Invalidate on stop or restart, account or credential-mode change, container lifecycle change, and any failed or 401 bridge request. Mutations that dispatch keep the full path.
- [x] **T-3 fast path.** Validate a control change against the progressive state view's composer and preserve the caller's transcript window in the response.
- [ ] ~~**T-3 tail limit.** Return only a tail after both renderer callers can merge it without shrinking the visible transcript.~~ Struck 2026-12-06; see Notes, "Struck boxes".
- [x] **T-4.** On a bridge hint, read only the parts the hint named.
- [x] **Baseline, start path.** Point `container-benchmarks.test.ts` (or a new case beside it) at the real start path, from the start command to the last post-ready step, and record the figure.
- [x] **D-1.** Read the container label once and pass it on; run the five post-ready groups together; skip the project-files exec when nothing was staged.
- [x] **D-1, marker verify.** Moving the marker verify out of the helper container is a Medium change behind an image capability; do it only if the benchmark shows the helper is a large share. See Decisions.
- [x] **D-6.** Load allowlist entries with one `ipset restore` and run the gateway's readiness probes together. Starting the gateway earlier is the Medium part; see Decisions.
- [x] **D-7.** Replace the bare `sync` (see Decisions) and move the version banner after `ready`. Print the real `claude` and `opencode` state or drop those lines. *The `sync` change was approved by the maintainer on 2026-12-06 (Decision 4, first option); see Notes.*
- [x] **D-8.** Return a seed under 24 h at once and refresh it in the background.
- [x] **D-11.** Copy only each bridge's runtime directory contents that are needed at run time (`dist`), not sources and tests.

## Tests

- [x] N consecutive reads of a healthy container session inside the window spawn no Docker process; the first read after the window, after a container restart, after an account change and after a 401 each run the full check.
- [x] A replaced bridge (new host port or token) is noticed by the first read after a failed request.
- [x] A control change with an available state composer does one bounded projection read.
- [ ] ~~A control change with unavailable state or an empty model catalogue after discovery does at most one bounded projection read. The current fallback reads the projection to validate and then reads it again for the response.~~ Struck 2026-12-06; see Notes, "Struck boxes".
- [x] A transcript-only hint issues no state read.
- [x] The post-ready groups run concurrently and one failing group does not hide another's result.
- [x] `init-firewall.sh` produces the same sets through `ipset restore` as through per-entry adds (compare `ipset save` output in the image test).
- [x] The range cache returns a 2-hour-old seed without waiting and refreshes it; with no seed under 24 h it still fetches, and with nothing it still fails closed.
- [x] `bash docker/tests/final-image-smoke.sh <image>` passes on the rebuilt image, and each bridge still starts from `/opt/<bridge>`.

## Invariants to keep

- A cached bridge connection must notice a replaced bridge. Any failed or unauthorised request clears the entry.
- Catalogue and state reads are metadata: they must not touch `lastAccessed`, hydrate a transcript or re-attach an idle session.
- The firewall is applied before a restricted workload starts. Starting the gateway earlier must not start the runtime earlier.
- Nothing writes to a foreign or unmarked volume; every container mutation stays a durable lifecycle operation.
- GitHub ranges: with no usable seed the firewall fails closed.
- Bridge builds stay in the `bridge-build` stage; the final image receives only runtime directories.
- Docker is shared: label anything a test creates with `orkestrator.agent-session=<id>` and remove exactly that. Never prune.

## Decisions

1. **T-1, the reuse window.**
   - A short fixed window, the same 2 s local bridges use (recommended): one constant, one behaviour for both kinds.
   - Reuse until an invalidating event: fewest checks. Con: relies on every invalidation being wired; a missed one leaves a stale connection until a request fails.
2. **D-1, marker verify.**
   - Keep the helper container, fix the rest first (recommended): the other boxes are small and safe; measure before taking on the entrypoint change.
   - Move the verify into the root entrypoint behind an image capability: removes a container create per start. Con: older images keep the helper, and the "unmarked volume" rule has to be re-proved.
3. **D-6, gateway start.**
   - `ipset restore` and concurrent probes only (recommended first): small, in the script.
   - Also start the gateway as soon as its inputs exist: overlaps the firewall boot with runtime creation. Con: touches the lifecycle ordering; needs the "workload never starts before the firewall" proof.
4. **D-7, the bare `sync`.** This is a durability step.
   - `sync` the one file the comment names (recommended; **chosen, maintainer, 2026-12-06**): keeps the intent without flushing every filesystem.
   - Drop it: fastest. Con: loses whatever the flush was protecting; the reason it was added must be found first (`git log -S'sync' docker/entrypoint.sh`).
   - Leave it: no risk.

## Done when

- [x] The read-path counter shows zero Docker spawns for reads inside the window.
- [x] The real-path start benchmark exists and its before and after figures are in Notes.
- [x] The image smoke test passes on the rebuilt image.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, the owning
backend tests through `mise run test:files`, and `mise run test:agent:docker`
on a profile started with `--fixture-environments local,container`. Review
preparation runs `mise run test`. The image changes need
`bash docker/tests/final-image-smoke.sh <image>`, and the pull request's
"Container live qualification" run must be green or have a recorded reason.

## Needs live evidence or user approval

- The "Container live qualification" workflow runs on the pull request in CI.
- No paid provider call: container sessions are exercised with fake or loopback models.

## To-dos to update

- [0729](../../docs/todo/containers-and-environments/0729-container-benchmark-target-misses.md) task 3: the gateway boot (D-6) and the benchmark's coverage (D-1).
- [0870](../../docs/todo/containers-and-environments/0870-container-start-poll-quantisation.md): note the real-path benchmark.

## Notes

Built 2026-12-06 by the build pipeline on branch
`container-start-path-24a610e07c41-r1` (the pipeline names the branch; the ID
is in each commit and the PR title). Measurements on beelink: linux/x64, 16
CPUs, Docker Engine 29.9.2, the built-in default budget, image
`orkestrator-v2:eff2002-fd35cec06aba` built from this branch (removed after
the run).

### Drift re-check (2026-12-06, against `cd59fada5`)

Every cited site was re-opened before it was changed. None had drifted in
substance; line numbers matched within a few lines. T-1's
`provider-registry.ts`, `service.ts` and `local-server-runtime.ts` sites, T-3's
`session-operations.ts:732-845`, T-4's `native-session-push-topic.ts:353-383`
and `:481-551`, D-1's `environment.ts:1552-1608` and `:1824-1840` and
`agent-accounts/containers.ts:485` and `:1537`, D-6's `init-firewall.sh` probes
and `firewall-domains.sh` loaders, D-7's `entrypoint.sh:1419-1420` and
`:1706-1715`, D-8's `github-ranges-cache.ts` and D-11's `Dockerfile:475-479`
all read as the report describes.

### Measurements

**T-1, read path.** `apps/backend/tests/commands-process-coverage.test.ts`
("efficiency 2002") pins one healthy container bridge resolution through the
start command: Claude 10 Docker processes (8 `docker exec`, including the host-login restriction in the credential-free fixture) and 2 HTTP probes,
Codex 8 (6 `docker exec`) and 1 probe. Before, every progressive read paid one
resolution, and a live round makes two reads. After, a read within 2 s of a
passed check runs no start command and no Docker process
(`native-agent/service-container-reads.test.ts`: ten reads in the window, one
start; the first read after the window, one more).

**T-3.** Before: two reads of the session's projection window (up to 513
rows) per control change. After: one body-free state view read (HTTP bridges
and OpenCode answer it from `sessionStateSnapshot`) and one window read. The
model-dependent validation, including Fast mode, waits for cold discovery in
the state read. Validation falls back to the full projection when state is
unavailable, the required model catalogue is empty after discovery, or a
Claude execution-profile selection needs its `/init` catalogue.

**D-1, start path** (`container-benchmarks.test.ts`, new `start_environment`
case, warm restart of a restricted runtime whose setup already ran, n=5 per
run):

| Run | Code | Total, median (min–max) | Docker calls | After the operation commits |
| --- | --- | --- | --- | --- |
| `bmxb3o8f0` | before D-1 (`f82027469`) | 2,612 ms (2,555–2,844) | 18 | 64 ms |
| `bmxb3nig0` | after D-1 | 2,535 ms (2,421–2,582) | 16 | 46 ms |
| `bmxb3p8v0` | after D-1, with gaps between command starts | 2,663 ms | 16 | 50 ms |
| `bmxb6xpsk` | after review fixes, with completion-based call durations | 2,500 ms (2,449–2,547) | 16 | 47 ms |

The two calls removed are the second inputs-revision label inspect and the
`/project-files` repair exec (the benchmark's project stages no files). The
wall-clock change is within run-to-run noise at n=5; the fixture is an
agent-test profile with no MCP management, so the GitHub credential and MCP
groups that now run in parallel do no work here. Completion-based medians
from `bmxb6xpsk` on Linux x64 (16 CPUs, Engine 29.9.2) were 1,075 ms for the
readiness exec, 446 ms for the storage marker helper (`docker run`), 453 ms
for the gateway's firewall wait, 183 ms for gateway start and 97 ms for
runtime start. All other call medians were under 50 ms. Earlier figures
measured time between command starts and included any backend work before
the next call.

**D-6.** `docker/tests/firewall-restore-test.sh`, in the image as root with
`NET_ADMIN` and `--network none`, 301 synthetic ranges:

| Policy | Entries | Per-entry `ipset add` | One `ipset restore` |
| --- | --- | --- | --- |
| 2 | 303 | 199 ms (174 ms in a first run) | 24 ms (13 ms) |
| 3 | 608 | 397 ms (385 ms) | 18 ms |

`ipset save` output is identical apart from timeouts and the hash seed.

**D-11.** Bytes in `/opt/*-bridge` outside `dist`: about 18.5 MiB in an
earlier development image (`orkestrator-v2:dev-4caad292fa92`, an unrecorded
commit, so an approximate before: claude 4,424 KiB, codex 8,136, acp 2,300, pi
2,140, cursor 1,972), 0 in this branch's image. All five bridges start from
`/opt/<bridge>/dist` in `final-image-smoke.sh`, which passed in 26 s.

**D-7 and D-8** have plain mechanisms and no measurement box.

### Decisions taken

- **T-1, the reuse window:** 2 s, the local bridges' window (Decision 1,
  recommended). The entry is cleared by every operation on the container's
  bridge queue (start, stop, login sync, account reconcile, input revocation;
  credential-mode changes reach the bridge this way), an active-account
  switch, a login renewal, a container lifecycle operation, and a request
  that fails to connect or answers 401 or 5xx. A failed request clears only
  the entry with matching port and token. OpenCode keeps the full start path:
  its provider does not make its requests through the reporting `fetch`, so
  a failed request could not clear the entry.
- **T-3, the answer's size:** the box asks for a tail-limited projection.
  Both renderer callers replace their visible messages with the answer
  (`applyMutationProjection` keeps only paged-in history; `AgentInfoButton`
  stores the projection whole), so a 32-message tail would shrink the
  transcript on every control change. The answer keeps the session's own
  window, which is bounded (`NATIVE_PROJECTION_MAX_WINDOW_MESSAGES` and
  bytes). The normal path does one bounded read per change; the tail-limit
  box and the fallback one-read box are struck (see "Struck boxes").
- **T-4, when a hint narrows the read:** only a read that hints alone made
  due, with settled tokens for the part it skips, and only while the last
  full read is within the bridge backstop (30 s), so a run of single-part
  hints never postpones the other part's backstop. Backend wakes,
  continuity and partless hints, cadence, error and pending reads read both.
  `metrics().narrowedReads` counts the narrowed reads.
- **D-1, the post-ready groups:** the groups run together on each side of
  the lifecycle operation's commit: project files, allowlist and MCP before
  it, GitHub credential, agent accounts and entry port after it. Merging the
  two sides would let the operation report success before its steps ran.
  Account synchronization retries the inputs-revision inspect after a failed
  pre-start label read.
  The first failure in the old order is still the start's error, once every
  group has finished; later failures are logged
  (`[docker] start.post-ready-failed`). Creation now labels a container
  `orkestrator-project-files=none` when it staged nothing into
  `/project-files`; a container without the label (older, or with staged
  files) still runs the repair exec.
- **D-1, marker verify (Decision 2):** kept the helper container, the
  recommended option. The completion-based benchmark measured 446 ms for
  the helper in a 2.5 s warm start, behind the readiness exec. Moving the verify
  into the root entrypoint behind an image capability remains a candidate
  follow-up, not opened as an item here (see Needs a look in the PR).
- **D-6, gateway start (Decision 3):** `ipset restore` and concurrent probes
  only, the recommended first step. When the egress filter is enforced the
  GitHub probe runs after the quiet marker is removed, so it stays a counted
  connection. Starting the gateway earlier is not done.
- **D-8:** a seed under 23 h is served at once and refreshed in the
  background (deduplicated per file, with the existing 5-minute backoff
  after a failure). 23 h rather than 24 h leaves an hour for the container
  that receives it to boot before the firewall's one-day limit. An older
  seed, or none, still waits for the fetch and fails closed without one.

### Struck boxes (2026-12-06)

Two T-3 boxes are struck, not ticked. Neither was done, and neither is
claimed done. T-3's finding, two full projection reads per control change, is
fixed for the normal path: one body-free state read and one bounded window
read (see Measurements). Both struck boxes are outside this item's scope and
are candidate follow-ups (named in the PR's Needs a look). This item may edit
only its own row in the index, so no new item was opened here.

- **T-3 tail limit** (struck 2026-12-06). The box's own precondition is not
  met: both renderer callers replace their visible messages with the answer
  (`applyMutationProjection` in `apps/web` keeps only paged-in history;
  `AgentInfoButton` stores the projection whole). A tail answer would shrink
  the visible transcript on every control change. Meeting the precondition
  needs a renderer merge change in `apps/web`, outside this item's area
  (backend native agent and containers, `docker/`). The answer keeps the
  session's own window, which is bounded by
  `NATIVE_PROJECTION_MAX_WINDOW_MESSAGES` and its byte cap.
- **Fallback one-read test** (struck 2026-12-06). The fallback in
  `updateProjectionControls` (`native-agent/session-operations.ts`) still
  reads twice when the state view is unavailable or the catalogue is empty
  after discovery. The validation read happens before the provider applies
  the change, so its projection is stale by the time the answer is built,
  and the answer read cannot reuse it. Removing the second read needs either
  a composer-only read from every provider (a provider contract change) or a
  way to patch the pre-change projection with the applied controls; both
  are larger than this item's T-3 scope. The fallback stays as it is;
  `native-agent/session-operations.test.ts` ("a state view %s falls back to
  the full read to validate") pins its two reads.

### D-7, the bare `sync`: approved by the maintainer, 2026-12-06

The version banner already printed after `ready`, and a missing CLI prints
`not found` instead of `installed` (`681f2f09f`). The bare `sync` came with the
initial commit (`176589bc2`, 2026-01-15) and its comment names the Claude
config written just above it (`$HOME/.claude.json`). Writes are visible to
other processes without a flush, so it added only crash durability, for every
filesystem the container sees.

Decision 4, first option (`sync` the one file), was approved by the
maintainer on 2026-12-06 and built by the efficiency sign-offs pipeline:
`docker/entrypoint.sh` now runs
`sync -- "$HOME/.claude.json"`, flushing only that one file after either
create or replacement. A host crash can still lose the directory entry
because the parent directory is outside the flush. A failed flush only warns, because the bare `sync`
reports nothing and never stopped the boot under `set -e`, and readers inside
the container see the write without a flush.

- `tests/unit/entrypoint-claude-json-sync.test.ts` exercises creation,
  replacement and the nonfatal failure under `set -e` with a portable stub.
- Image `orkestrator-v2:eff-signoffs-add521f0a7d7`, built from this change on
  beelink: `bash docker/tests/final-image-smoke.sh` passed. A labelled
  throwaway container from it reached `ready` with no flush warning in its
  log. The image and container were removed afterwards.
- Image `orkestrator-v2:eff-signoffs-r2-ac15e7d3`, rebuilt on beelink after
  the sync was narrowed to the one file: `final-image-smoke.sh` passed, and
  the image's entrypoint carries the single-file line. The image was removed
  afterwards.

### Open: needs live evidence

- The "Container live qualification" workflow on the pull request (CI), which
  also runs the new `start_environment` benchmark case.
- `mise run test:agent:docker` (Validation) was not run in this stage.

## Work log

- 2026-12-06: D-6, D-7 (banner), D-8, D-11 and the image test (`681f2f09f`);
  image built and `final-image-smoke.sh` passed.
- 2026-12-06: read-path baseline and T-1 (`d85ea335d`).
- 2026-12-06: T-3 (`0dd9d197d`), T-4 (`f82027469`).
- 2026-12-06: D-1 (`8a0cc990c`) and the `start_environment` benchmark
  (`c62fee015`), measured before and after on the branch image.
- 2026-12-06: D-7's single-file `sync` built after the maintainer's sign-off
  (efficiency sign-offs pipeline, branch
  `efficiency-signoffs-4e59ade519b4-r1`); image smoke passed. Every box is
  ticked or struck; status `done`.

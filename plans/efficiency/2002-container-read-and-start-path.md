---
id: 2002
title: "Container sessions: read path and start path"
phase: 2
plan: "T-1, T-3, T-4, D-1, D-6, D-7, D-8, D-11"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-05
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

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] **Baseline, read path.** Add a spawn-count seam on container connection resolution and a harness workload (or a focused test) that counts Docker process spawns and HTTP probes per progressive read of a container session. Record the count before changing anything.
- [ ] **T-1.** Remember the last fully checked `{hostPort, authToken}` per `agent:container` and return it without Docker calls for a short window. Invalidate on stop or restart, account or credential-mode change, container lifecycle change, and any failed or 401 bridge request. Mutations that dispatch keep the full path.
- [ ] **T-3.** Validate a control change against the progressive state view's composer and return a tail-limited projection, so a change does one bounded read.
- [ ] **T-4.** On a bridge hint, read only the parts the hint named.
- [ ] **Baseline, start path.** Point `container-benchmarks.test.ts` (or a new case beside it) at the real start path, from the start command to the last post-ready step, and record the figure.
- [ ] **D-1.** Read the container label once and pass it on; run the five post-ready groups together; skip the project-files exec when nothing was staged.
- [ ] **D-1, marker verify.** Moving the marker verify out of the helper container is a Medium change behind an image capability; do it only if the benchmark shows the helper is a large share. See Decisions.
- [ ] **D-6.** Load allowlist entries with one `ipset restore` and run the gateway's readiness probes together. Starting the gateway earlier is the Medium part; see Decisions.
- [ ] **D-7.** Replace the bare `sync` (see Decisions) and move the version banner after `ready`. Print the real `claude` and `opencode` state or drop those lines.
- [ ] **D-8.** Return a seed under 24 h at once and refresh it in the background.
- [ ] **D-11.** Copy only each bridge's runtime directory contents that are needed at run time (`dist`), not sources and tests.

## Tests

- [ ] N consecutive reads of a healthy container session inside the window spawn no Docker process; the first read after the window, after a container restart, after an account change and after a 401 each run the full check.
- [ ] A replaced bridge (new host port or token) is noticed by the first read after a failed request.
- [ ] A control change does one bounded projection read.
- [ ] A transcript-only hint issues no state read.
- [ ] The post-ready groups run concurrently and one failing group does not hide another's result.
- [ ] `init-firewall.sh` produces the same sets through `ipset restore` as through per-entry adds (compare `ipset save` output in the image test).
- [ ] The range cache returns a 2-hour-old seed without waiting and refreshes it; with no seed under 24 h it still fetches, and with nothing it still fails closed.
- [ ] `bash docker/tests/final-image-smoke.sh <image>` passes on the rebuilt image, and each bridge still starts from `/opt/<bridge>`.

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
   - `sync` the one file the comment names (recommended, needs maintainer sign-off): keeps the intent without flushing every filesystem.
   - Drop it: fastest. Con: loses whatever the flush was protecting; the reason it was added must be found first (`git log -S'sync' docker/entrypoint.sh`).
   - Leave it: no risk.

## Done when

- [ ] The read-path counter shows zero Docker spawns for reads inside the window.
- [ ] The real-path start benchmark exists and its before and after figures are in Notes.
- [ ] The image smoke test passes on the rebuilt image.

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

## Work log

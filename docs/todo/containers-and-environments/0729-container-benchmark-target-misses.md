# Container benchmarks in CI miss three regression targets, and nobody has recorded why

Checked against `main` at `863b5782` (2026-10-27). Attribution, call cuts,
re-baseline and CI record done 2026-10-28 on `main` at `79f3bc97`. The
reference-host run completed 2026-12-03 on `main` at `7bf5f8ae`. The
November 30 CI run met the calls target after 0729 and 0870. Task 3's
fresh-to-ready target was decided by the user and re-baselined on
2026-12-06 on `main` at `5124c9a58`, which finished the last open task.

The container benchmark (C28) in the "Container live qualification" workflow
reports 26 to 28 Docker CLI calls per fresh environment against a target of at
most 21, on both GitHub runner architectures. 0022 recorded 15 on 2026-10-25,
before the external egress gateway landed. On linux-x64 the 0109 PR also
pushed warm start to 2.14 s (target at most 2 s), and fresh-to-ready is 3.04 to
3.41 s (target at most 3 s). `container-qualification.md` says a miss is fixed
or its reason recorded before the change merges; neither happened for the
egress gateway (#1279) or 0109 (#1307). The Linux arm64 figures 0022 lists as
missing already exist as CI artefacts. Found in
to-do 0022's task analysis (retired 2026-11-11).

## Task analysis

Analysed 2026-10-27 against `main` at `863b5782`; task 3 narrowed and task 5
done 2026-12-03 against `main` at `7bf5f8ae`; task 3 updated 2026-12-06 by
efficiency item 2002, against `main` at `cd59fada5`; task 3 done 2026-12-06
against `main` at `5124c9a58`.

### Tasks

1. **Attribute the extra Docker calls**: find which calls took a fresh environment from 15 to 26, and from 26 to 28. Status: done 2026-10-28 (the report now attributes every call by phase, container and verb).
2. **Explain the start-time rise with 0109**: find what added 300 to 600 ms to warm start and fresh boot. Status: done 2026-10-28 on Docker Desktop: readiness-poll quantisation, not the relay copy. Confirmation on the reference host is task 5.
3. **Fix or record each miss**: apply the merge-gate rule to the three misses, re-baselining only with a stated reason. Status: done 2026-12-06. The user decided on 2026-12-06 to re-baseline fresh to ready with the gateway's share stated: the harness now reports that share, and the target is ≤ 4.2 s, 3 s for the runtime's own path plus 1.2 s for the gateway, met in three reference-host runs at `5124c9a58` (3.81 to 3.85 s). Done 2026-10-28 for the other two: calls were cut by 1 + k per fresh start and the target re-baselined to ≤ 27 with the gateway's share stated, and the start-time misses were recorded as poll quantisation, fixed by [0870](0870-container-start-poll-quantisation.md). On 2026-12-03 calls (17) and warm start (1.44 to 1.52 s) met their targets on CI and the reference host. Fresh to ready still misses (4.17 to 4.27 s on the reference host, 3.15 s and 3.70 s on CI) with one readiness exec, so quantisation no longer explains it; the likely cause is the gateway's serial boot, and the target decision is below.
4. **Record the CI numbers, arm64 included**: copy them into `container-qualification.md` before the artefacts expire. Status: done 2026-10-28 (runs 40409285999 and 40746551838, both architectures).
5. **Reference-host run at HEAD**: run the harness on the host the targets were set on. Status: done 2026-12-03 on omarchy-hp at `7bf5f8ae`, three runs; calls, warm start and every other target met, fresh to ready missed (task 3). Figures in [container qualification](../../development/container-qualification.md#reference-host-benchmarks-at-head-on-omarchy-hp-2026-12-03). The 2026-10-30 attempt at `cd7bbe3e` had failed with `resource-exhausted`, because 29 leaked probe networks (to-do 0241, retired 2026-11-10; see [disk usage](../../development/disk-usage.md#what-you-clean-yourself)) held every default range until the 2026-11-26 [sweep](../../development/container-qualification.md#probe-network-sweep-on-omarchy-hps-pre-fix-backlog-2026-11-26).

### 1. Attribute the extra Docker calls

**Problem.** Calls per fresh environment nearly doubled and the report cannot say where.

**Context.** The harness counts every `docker` invocation in the process across the storage, create and boot phases and reports only their sum (`apps/backend/tests/container-benchmarks.test.ts:56-63`, `:219`). The boot phase is `startRuntime` (`apps/backend/tests/container-live-start.ts:10-13`): `prepareEgressGatewayForStart`, then `docker start`.

**Investigation.** Confirmed from the downloaded reports (`gh run download`):

| Run | Head | linux-x64 calls (min / median) | linux-arm64 calls (min / median) |
| --- | --- | --- | --- |
| 40304582303, weekly `main` | `f1223e0b` | 25 / 26 | 26 / 26 |
| 40333566613, 0058 PR | `69857dac` | 26 / 28 | 26 / 26 |
| 40338400817, 0109 PR | `e8306626` | 28 / 28 | 28 / 28 |
| 40409285999, 0109 PR | `e53ea683` | 28 / 28 | 28 / 28 |

- The 15 in 0022 was measured on Docker Desktop arm64 on 2026-10-25, before the egress gateway (`c55807f9`, #1279, 2026-10-25 19:58 UTC). No CI figure exists from before the gateway, so 15 to 26 mixes a platform change with the gateway.
- A restricted runtime now has a second container: the gateway's create (`createEgressGateway`, `apps/backend/src/core/egress-gateway.ts:246-277`), and in `prepareEgressGatewayForStart` (`:354-400`) its lookup, inspection, start, firewall wait and a final inspect all count. This is the likely source of most of the jump, not yet counted call by call.
- The firewall wait polls every 250 ms and spends two calls per unfinished poll, `gatewayFirewallState` and `inspectGateway` (`waitForEgressGatewayFirewall`, `:304-334`). The count therefore depends on how long the gateway's firewall takes to apply: one more poll is exactly two more calls. That fits the 0058 x64 run moving between 26 and 28 before 0109, and 0109's steady 28.
- 0109 also added one `docker cp` per gateway create, `copyGithubRangesSeed` (`egress-gateway.ts:253`, `apps/backend/src/core/git/github-ranges-cache.ts:120-133`), when a GitHub ranges seed exists. Whether the benchmark's context has a seed is unconfirmed. (Since 2026-11-15, [7549](7549-rootless-docker-cp-refusals.md) task 2, gateways and in-container-firewall runtimes bind the seed directory instead, so creation makes no seed copy; the start path adds one `docker inspect` per booted firewall container (a runtime behind a gateway or in full mode adds none), and a copy only for a container created before the bind.)
- Certainty: the totals are confirmed; the attribution is likely but unmeasured.

**Decisions.**

- **How to attribute the calls?**
  - **Report calls per phase, and per gateway versus runtime, in the benchmark JSON (recommended).**
    - Pros: every later run explains itself; the harness already wraps each phase in `timed`.
    - Cons: a report format change; a counted call list must stay content-free (verbs only, no arguments).
  - **Trace once with a `docker` shim that logs each verb.**
    - Pros: no harness change.
    - Cons: one-off evidence; the next regression needs the same work again.

**Result (2026-10-28).**

- The report now carries `freshRestricted.dockerCallsByPhase`,
  `dockerCallsByTarget` and `dockerCallBreakdown`, and the same for warm
  starts. The harness observes each call through
  `observeCommandInvocations` (`apps/backend/src/core/shell.ts`) and keeps
  only `<step> <container> <verb>` counts. It learns the runtime's and
  gateway's identities from the calls themselves, so attribution costs no
  call.
- Before the cuts, a steady fresh start cost 17 + 2k + R calls, where k is
  the number of unfinished firewall polls and R the number of readiness
  polls:
  - storage: 5 (two volume creates and inspects, one helper `run`);
  - create: 6 (network inspect and create, `ps`, gateway create, seed
    `cp`, runtime create);
  - gateway up: 5 + 2k (the runtime's network-mode and state inspects, the
    gateway's inspect and start, an exec and an inspect per unfinished
    poll, and the final exec);
  - `docker start`: 1;
  - readiness: R.
- 15 to 26 is the gateway's 6 + 2k: its create, the two runtime inspects,
  its inspect, its start and the polls.
- 26 to 28 is 0109's seed `cp` (the benchmark's data directory fetches a
  seed, so it is always copied) plus one more readiness poll (task 2).
- The first run of a process also pays six one-off capacity probes (`info`
  twice, `system df`, `context inspect`, and a probe `create` and `rm`),
  which is CI's maximum of 34 or 35.
- Measured on Docker Desktop, arm64, at `79f3bc97`. The evidence is in
  [container-qualification.md](../../development/container-qualification.md#benchmarks-on-linux-engine-ci-and-the-call-and-start-time-misses-2026-10-28).

### 2. Explain the start-time rise with 0109

**Problem.** Warm start on x64 went from 1.52 s to 2.14 s with 0109, over the 2 s target. Fresh-to-ready on x64 is over 3 s.

**Context.** 0022's analysis attributed the rise to `startDockerContainer`'s extra inspection and network check (`apps/backend/src/core/containers/start.ts:185`).

**Investigation.** That attribution does not hold on the success path.
- `startDockerContainer` issues one `docker start` and returns (`containers/start.ts:197-203`). It inspects only after an address-in-use failure (`:204-240`). In the benchmark only the gateway goes through it (`egress-gateway.ts:369`); the runtime gets a bare `docker start`.
- The rise is in the boot phase on both architectures: x64 `startToReady` 2.64 to 2.98 s and warm start 1.52 to 2.14 s; arm64 2.40 to 2.66 s and 1.63 to 1.90 s (weekly run against the two 0109 runs). Storage and create phases did not move.
- x64 fresh-to-ready was already 3.04 s on the weekly `main` run and 3.35 s on the 0058 run, so that miss predates 0109; 0109 took it to 3.40 to 3.41 s.
- A likely cause is the image, not the backend: `relay_staged_inputs` (`docker/network-policy-entrypoint.sh:165-196`) runs on every boot. The benchmark stages a small Claude home for every runtime (`container-benchmarks.test.ts:71`, `:103`). On a GitHub runner the host user is not uid 1000, so `node` cannot read the staged mount and the relay copies it on every start. On a uid-1000 host it only runs the readability checks. So the rise may be specific to hosts like CI. Unconfirmed.
- Certainty: the numbers are confirmed; the cause is a hypothesis.

**Decisions.**

- **How to find the cost?**
  - **Run the harness at `1aabf049` and its parent on the reference host (uid 1000) and compare with CI (recommended).**
    - Pros: separates the relay's copy (CI only) from anything every host pays; uses the existing harness.
    - Cons: needs a quiet window on a busy host.
  - **Time the entrypoint's steps inside the container.**
    - Pros: points at the exact step.
    - Cons: needs timing output in the image, which must stay content-free and bounded.

**Result (2026-10-28).** The relay hypothesis does not hold, and neither does
the recommended way of testing it on the reference host, which was not
reachable (task 5). The cause was found on Docker Desktop instead.

- On the warm path the backend changed nothing in 0109. The benchmark's
  warm stop leaves the gateway running, so a warm start never reaches
  `startDockerContainer`. The rise is therefore in the image's boot.
- The relay's copy, timed alone in a throwaway container of the HEAD image
  with the benchmark's Claude home owned by uid 1001, costs 13 to 19 ms per
  boot (2 to 4 ms when there is nothing to copy). That is far too small for
  300 to 600 ms.
- With the same harness, an image built at 0109's parent (`9791a425`) and
  the HEAD image ran alternately, five runs in all. Fresh
  `startToReady.ready` fell into two clusters exactly one poll period apart:
  about 1.50 s (6 readiness polls) and about 1.82 s (7 polls). The parent's
  image mostly took 6 polls and HEAD's mostly 7.
- So 0109's per-boot cost is small, and it costs a whole poll period
  (250 ms sleep plus one exec, about 320 ms here) once it crosses a
  boundary. CI's 300 to 600 ms is one or two periods, and CI's 28 includes
  one more readiness exec.
- Warm-start medians moved 0.4 s between runs of the same image here, and
  CI's arm64 warm start moved from 1.90 s to 2.28 s between two runs with no
  boot-path change. So a single run cannot show a step this small.
- Certainty: the quantisation is measured. That the reference host shows
  the same effect is inferred.

### 3. Fix or record each miss

**Problem.** Three targets are missed and the rule in `container-qualification.md` was not applied when the changes merged.

**Context.** The targets were set on Linux x86_64, 12 CPUs, Engine 29.7.2, no budget (`docs/development/container-qualification.md`, "Benchmarks"). CI runs 4-CPU runners on Engine 28.0.4 with the built-in default budget.

**Investigation.** Neither `container-qualification.md` nor 0109's file mentions the CI numbers. The weekly runs will keep reporting the misses.

**Decisions.**

- **What to do about the calls target?**
  - **Cut the calls that attribution shows are avoidable, then re-baseline the target to the remainder with the gateway's share stated (recommended).**
    - Pros: the gateway is a second container by design, so some rise is legitimate; a stated budget keeps later rises visible.
    - Cons: needs task 1 first.
  - **Keep 21 and treat every run as a miss until calls are cut to it.**
    - Pros: the strictest reading.
    - Cons: likely unreachable with a gateway, so the target stops meaning anything.
- **What to do about the start-time targets?**
  - **Keep them, and fix the cause if the reference host also misses; record "CI runner only: relay copy" if it does not (recommended).**
    - Pros: targets stay tied to the reference host they were set on.
    - Cons: CI keeps showing a red figure that has a recorded reason.
  - **Re-baseline the timings to CI.**
    - Pros: one repeatable host, run weekly.
    - Cons: runner hardware can change under the targets, and it would hide a real 0109 regression.

**Result (2026-10-28).**

- **Calls.** Two cuts remove 1 + k calls from every fresh start, giving
  16 + k + R:
  - `createDockerContainer` records the runtime's network owner
    (`rememberNetworkOwner`, `containers/network-owner.ts`), so the first
    start does not inspect its network mode.
  - `waitForEgressGatewayFirewall` inspects the gateway only when its exec
    fails: an exec that ran proves the gateway runs.

  A warm start whose running gateway already reported `applied` skips the
  second read. Docker Desktop went from a median of 31 (steady runs 28 to
  31) to 24 or 25 in all six runs after the change, and warm starts from 12
  calls to 10 or 11. The target is now ≤ 27, re-baselined as 21 for the
  runtime's own path plus the gateway's 6 fixed calls (create, seed copy,
  the runtime's state inspect, the gateway's inspect and start, and the
  first firewall read; on 2026-11-15
  [7549](7549-rootless-docker-cp-refusals.md) task 2 bound the seed
  directory instead, so the seed copy was replaced by one inspect of a
  stopped gateway before its start, a gateway still adds 6 and the target is
  unchanged).
  The old code's 28 still misses it. CI's decomposition predicts 24 to 26
  after the cuts. Confirmation on the first CI run stays open under
  Qualification.
- **Start time.** The targets are kept. The x64 fresh-to-ready miss
  predates 0109, and the warm-start misses are a quantisation step on top
  of runner variance. Both reasons are recorded in `container-qualification.md`.
  Removing the quantisation needs a readiness change that the live
  readiness-fault suites must re-qualify, so it is
  [0870](0870-container-start-poll-quantisation.md).

**Result (2026-12-03): fresh to ready still misses, for another reason.**
Measured on omarchy-hp at `7bf5f8ae` (task 5) and in the weekly CI run
46449525781 (`main` `53a82bbb`), both after 0870:

| Fresh to ready (≤ 3 s), median | storage | create | gateway | runtime start | ready |
| --- | --- | --- | --- | --- | --- |
| omarchy-hp, 4.17 to 4.27 s (three runs) | 0.58 to 0.60 s | 0.45 to 0.49 s | 1.20 to 1.25 s | 0.14 s | 1.66 to 1.71 s |
| CI x64, 3.15 s | 0.21 s | 0.13 s | 1.00 s | 0.09 s | 1.66 s |
| CI arm64, 3.70 s | 0.25 s | 0.15 s | 1.12 s | 0.10 s | 1.88 s |

- Readiness is one exec and the gateway's firewall wait one read, so
  quantisation is no longer in the figure.
- The gateway boots in series before the runtime starts: about 1.2 s here,
  plus its create (about 0.17 s, a `docker create` of the image timed
  outside the harness on this daemon). Without that, the runtime's own path
  here is about 2.8 to 2.9 s, inside the target. The target was set before
  the gateway existed.
- The reference host is slower than CI at storage and create. The sums of
  the step medians range from 1.03 to 1.08 s against 0.34 s on x64. A
  `docker create` takes about 170 ms and a `docker run --rm` about 450 ms
  on its daemon. Not attributed further
  (containerd snapshotter on btrfs, or Engine 29.9.1 against the 29.7.2 the
  targets were set on).
- Certainty: the step times are measured; the gateway's share of the create
  step is estimated from the separate timing, because the fresh report has
  no per-call durations.

**Decisions (2026-12-03).**

- **What to do about the fresh-to-ready target?**
  - **Report the gateway's share of a fresh start in the harness, then re-baseline the target as ≤ 3 s for the runtime's own path plus that share, stated as for the calls target (recommended).**
    - Pros: the same rule the calls target already follows; the gateway is a second container by design, and its serial boot is what the old target never had to pay; a stated share keeps a later rise in either part visible.
    - Cons: a harness change (per-call or per-container durations in `freshRestricted`, content-free like `stopEnvironment.dockerCallMs`) before the number is set; the total target loosens to about 4.5 s.
  - **Overlap the gateway's boot with the runtime's storage and create.**
    - Pros: a real latency gain for users, up to the storage step plus the runtime's create (about 0.8 s on this host).
    - Cons: changes the durable start operation's ordering and its failure cleanup, so the live lifecycle and readiness suites must re-qualify it; the reference host would still be about 3.5 s, over 3 s.
  - **Keep ≤ 3 s and treat every run as a miss.**
    - Pros: the strictest reading.
    - Cons: every host misses, including CI x64 at 3.15 s, so the target stops informing decisions.

**Update (2026-12-06, efficiency item
[2002](../../../plans/efficiency/2002-container-read-and-start-path.md)).**
Task 3 stays open; neither change below sets the target.

- **Gateway boot (D-6).** The firewall now loads the GitHub ranges and the
  domain addresses with one `ipset restore` each instead of one `ipset add`
  process per entry, and runs its readiness probes together. In the image on
  beelink, 303 policy-2 entries load in 24 ms instead of 199 ms and 608
  policy-3 entries in 18 ms instead of 397 ms. The overlap option above
  (start the gateway before the runtime's storage and create) was not taken:
  2002's Decision 3 takes the in-script change first. Fresh to ready was not
  re-measured on the reference host; the next omarchy-hp or CI run shows
  the gateway step's new share.
- **Benchmark coverage (D-1).** `container-benchmarks.test.ts` has a new
  `start_environment` case: the real start command (`startEnvironmentOnce`)
  on a warm restart, from the command to its last post-ready step, with the
  operation's phases, the Docker calls and each call's duration
  (`results.startEnvironment`). On beelink it measured 2.5 to 2.7 s and 16
  calls after 2002's start-path changes (18 before). That figure includes
  the storage marker helper (446 ms in the completion-based run) and the
  post-ready steps omitted from the older warm-start figure. The ≤ 2 s
  warm-start target measures a shorter path.

**Result (2026-12-06): the user's decision, taken.** The user chose the
recommended option on 2026-12-06: report the gateway's share, then set the
target as ≤ 3 s for the runtime's own path plus that share, as the calls
target is set.

- The fresh results now carry `freshRestricted.dockerCallMs` (each call's
  duration under `<step> <container> <verb> #n`, content-free like
  `stopEnvironment.dockerCallMs`), `gatewayShare` and `runtimePath`. The
  gateway's share is its whole `boot.gateway` step plus its create; the
  runtime's own path is the rest of `total`
  (`gatewayShareMs`, `apps/backend/tests/container-benchmark-attribution.ts`).
- Three runs on omarchy-hp at `main` `5124c9a58` (two under the built-in
  default, one unrestricted), the first since 2002's batched firewall load:

  | Median | Run 1 | Run 2 | Run 3 |
  | --- | --- | --- | --- |
  | Fresh to ready | 3.82 s | 3.81 s | 3.85 s |
  | Gateway's share (its boot step, its create) | 1.13 s (0.95, 0.20) | 1.14 s (0.95, 0.19) | 1.14 s (0.95, 0.19) |
  | Runtime's own path | 2.68 s | 2.68 s | 2.67 s |

- The gateway step fell from 1.20 to 1.25 s (2026-12-03) to 0.95 s, which
  is 2002's batched firewall load.
- **Target:** fresh to ready ≤ 4.2 s, stated as ≤ 3 s for the runtime's own
  path plus 1.2 s for the gateway's share (the reference host's 1.13 to
  1.14 s medians, rounded up to the next tenth). Each part is also compared
  on its own, so a rise in either stays visible. All three runs meet it.
- The figures and the new target are in
  [container qualification](../../development/container-qualification.md#reference-host-benchmarks-at-the-base-commit-on-omarchy-hp-2026-12-06).

### 4. Record the CI numbers, arm64 included

**Problem.** 0022 says Linux arm64 has never been measured, but four CI runs measured it.

**Context.** The workflow uploads `container-benchmarks-linux-<arch>` with `retention-days: 30` (`.github/workflows/container-live-qualification.yml:174-184`), so the 2026-10-26 reports expire around 2026-11-25.

**Investigation.** Run 40409285999 (image `sha256:e12b0404d188…` arm64, `sha256:5cadbe5b0185…` x64; 4 CPUs, Engine 28.0.4, built-in default):

| Measure (target) | linux-arm64 | linux-x64 |
| --- | --- | --- |
| Fresh to ready (≤ 3 s) | 2.96 s | **3.40 s** |
| Docker calls per fresh environment (≤ 21) | **28** | **28** |
| Three concurrent, slowdown (≤ 1.5×) | 1.11× | 1.44× |
| Warm stop (≤ 1 s) | 0.10 s | 0.13 s |
| Warm start (≤ 2 s) | 1.90 s | **2.14 s** |
| 5,000-file copy (≤ 20 s) | 13.0 s | 14.6 s |
| Calls per minute, view open (≤ 36) | 24 | 24 |
| Followers after grace (0) | 0 | 0 |

**Decisions.**

- **Where to record them?**
  - **Copy the table into `container-qualification.md` with run IDs and image digests, and tick 0022's arm64 item (recommended).**
    - Pros: evidence survives the artefact expiry; closes 0022's item with numbers that exist.
    - Cons: the numbers come from a PR branch, not `main`.
  - **Wait for the next weekly run on `main`.**
    - Pros: measures merged code.
    - Cons: `main` now holds the same code, so it adds nothing but delay.

**Result (2026-10-28).** Both 2026-10-26 runs' figures, and run 40746551838
(the 0728 PR, 2026-10-28), are in `container-qualification.md` with run IDs
and full image digests. In the later run arm64 also missed fresh to ready
(3.14 s) and warm start (2.28 s). 0022's arm64 item is closed with these
figures.

### 5. Reference-host run at HEAD

**Problem.** No run on the 12-CPU reference host exists since the gateway.

**Context.** Tasks 2 and 3 depend on it.

**Investigation.** The harness needs `RUN_LIVE_DOCKER_TESTS=1`, `RUN_CONTAINER_BENCHMARKS=1` and a workspace-specific image.

**Decisions.**

- **Which host?**
  - **omarchy-hp, the Linux amd64 reference, in a quiet window (recommended).**
    - Pros: the host the targets were set on.
    - Cons: it runs production work; the run must use its own image and labels and leave nothing behind.
  - **A clean cloud VM of the same size.**
    - Pros: no interference with production.
    - Cons: a new baseline host, so its figures are not directly comparable.

**Result (2026-12-03).** Ran on omarchy-hp (12 CPUs, rootful Engine 29.9.1,
host uid 1000) at `main` `7bf5f8ae`, image
`orkestrator-v2:qual-0729-7bf5f8ae`
(`sha256:dcb897c4a7b25730cbda8a078605cbe162bee61a2ef05ac5c6e7d175e24152c3`),
three times: twice under the built-in default and once unrestricted, the
condition the targets were set under. The budget made no material
difference.

| Measure (target) | Runs 1 / 2 / 3 | Met? |
| --- | --- | --- |
| Fresh to ready (≤ 3 s) | 4.27 / 4.24 / 4.17 s | **missed** (task 3) |
| Incomplete fresh boots (none) | none | met |
| Docker calls per fresh environment, median (max) (≤ 27) | 17 (24) each | met |
| Three concurrent, slowdown (≤ 1.5×) | 1.19 / 1.23 / 1.27× | met |
| Warm stop (≤ 1 s) | 0.18 s each | met |
| `stop_environment`, login shell open (≤ 1.5 s) | 0.82 / 0.79 / 0.82 s | met |
| Warm start (≤ 2 s) | 1.51 / 1.52 / 1.52 s | met |
| 5,000-file copy (≤ 20 s) | 14.2 / 14.1 / 14.2 s | met |
| Calls per minute, view open (≤ 36) | 24 | met |
| Followers after grace (0) | 0 | met |

- Calls by phase, every steady fresh start: storage 5, create 5, gateway 5,
  runtime start 1, readiness 1; by container: gateway 5, runtime 4, neither
  8. The first start of a process adds 7 one-off probes (the 24). Warm
  starts cost 5.
- The weekly CI run on 2026-11-30 measured the same median of 17 (24 maximum)
  on both architectures, confirming the ≤ 27 target at that later revision.
  The earlier run's qualification is tracked below.
- Cleanup: the daemon had the same 3 networks (`bridge`, `host`, `none`), 0
  probe networks, 0 containers and 0 volumes before and after; the image tag
  was removed afterwards and nothing was pruned.
- The reference-host, CI and Docker Desktop figures are in
  [container qualification](../../development/container-qualification.md#reference-host-benchmarks-at-head-on-omarchy-hp-2026-12-03).

## Current state

- The benchmark asserts only that rebuilds succeed and no follower survives;
  the targets are still compared by hand. Every report now attributes its
  Docker calls (by phase, container and verb) and splits the boot into its
  gateway, `docker start` and readiness steps.
- Calls per fresh environment: 17 on the reference host and on CI (both
  architectures) since 0870. The target was tightened on 2026-12-06 to ≤ 18
  per fresh start and ≤ 5 per warm start (0870 task 3). Met.
- Warm start: 1.51 to 1.52 s on the reference host, 1.44 and 1.49 s on CI.
  Met.
- Fresh to ready: 3.81 to 3.85 s on the reference host on 2026-12-06,
  against the re-baselined ≤ 4.2 s (≤ 3 s for the runtime's own path, 2.67
  to 2.68 s; 1.2 s for the gateway's share, 1.13 to 1.14 s). Met. The
  harness now reports the gateway's share (task 3).
- The CI figures for both architectures and the reference-host runs are in
  `container-qualification.md`.
- Since efficiency item 2002 (2026-12-06) the gateway firewall loads its
  sets with `ipset restore`, and the benchmark also reports the whole start
  command (`startEnvironment`), not only gateway to ready.

## Outstanding work

Nothing. Task 3 was the last open task.

- The October 29 run's benchmark reports cannot be recovered: on
  2026-12-06 its artifact listing held only the two Docker build records,
  and the 30-day retention had passed. The November 30 CI run (17 calls on
  both architectures) and the reference-host runs of 2026-12-03 and
  2026-12-06 confirm the calls after the cuts, so no first-run comparison
  is left to make.
- The open question and the two Needs verification items below moved to
  [container qualification](../../development/container-qualification.md#benchmarks)
  ("Open points") when this file was retired.

## Assumptions and decisions

### Task 1: report the attribution in the benchmark JSON

Took the recommended option.

- The harness observes calls through a new `observeCommandInvocations`
  hook in `shell.ts`. It reduces each call to `<step> <container> <verb>`
  at once and keeps no arguments, so the report stays content-free.
- Identities come from the calls themselves, so attributing costs no
  Docker call and does not change the totals.
- Only sequential runs are attributed; concurrent runs would see each
  other's calls.

### Task 1: split the boot into three timed steps

Not offered as an option.

- The harness now starts runtimes through its own `bootRuntime`, which does
  what `startRuntime` (`container-live-start.ts`) does and times the
  gateway, `docker start` and readiness steps separately.
- Why: without the split, a start-time rise cannot be placed between the
  gateway and the image's boot, which is what task 2 needed.

### Task 2: no reference-host run; Desktop A/B instead

The recommended option was a run on the reference host, which was not
reachable from this machine.

- I built an image at 0109's parent and compared it with HEAD's image on
  the same harness, alternating them on Docker Desktop. That separates the
  image's per-boot cost from the backend. It does not reproduce CI's
  relay copy, which I timed on its own instead.
- The relay finding contradicts the analysis's hypothesis: the copy costs
  about 15 ms. The quantisation explains the rise on a host with no relay
  at all.

### Task 3: calls target ≤ 27

Took the recommended option: cut, then re-baseline.

- The cuts are the firewall wait's inspect per poll (the candidate the
  file named), the first start's network-mode inspect (the create already
  knows the network), and a warm start's second firewall read.
- The new target is the old 21 for the runtime's own path plus the
  gateway's 6 fixed calls. A tighter number fitted to Desktop's 24 or 25
  would have tied the target to one loaded host's poll counts. With this
  one, the pre-change code's 28 is still a miss.
- The October 29 run's report is unavailable, so first-run confirmation
  stays open. The November 30 CI report establishes the result for the
  revision with both changes.

### Task 3: keep the start-time targets and record the reason

Took the recommended option.

- The reason recorded is different from the one the option expected. It is
  not "CI runner only: relay copy" but readiness-poll quantisation, which
  every host pays, on top of runner variance.
- The fix changes how readiness is observed, and the live readiness-fault
  suites (C09) must re-qualify that. This task's scope allowed only the
  benchmark harness to run live, so the fix moved to new todo 0870 instead
  of landing here.

### Task 3: the benchmark's warm stop stays a bare `docker stop`

Not offered as an option.

- The real stop path also stops the gateway (`stopRuntimeContainer`). The
  benchmark's warm stop does not, so its warm start never restarts the
  gateway.
- I left it as it is so that warm figures stay comparable with earlier
  reports, and documented it under "Benchmarks".

### Task 4: record two CI runs

Took the recommended option.

- I recorded run 40409285999 (the one the analysis cited) and the newer
  green run 40746551838 (the 0728 PR), with full image digests.
- Why: the second run shows the run-to-run variance that the start-time
  reason depends on.

### Task 5: left open

The reference host was not reachable from this machine, and the delegation
excluded it.

### Task 5: attempted on omarchy-hp, still open (2026-10-30)

Took the recommended host, during todo
[0870](0870-container-start-poll-quantisation.md).

- The harness ran at `cd7bbe3e` with `orkestrator-v2:qual-0870-cd7bbe3e`.
  Its first fresh start failed at the environment network create
  (`resource-exhausted`) after 6 s.
- The cause: 29 unattached probe networks, leaked on 2026-10-28 before
  #1419, hold all 31 default address ranges. They belong to other runs,
  and the delegation allowed removing only what this run created, so I
  left them. The task stays open rather than closing on a run that never
  measured anything.
- What 0870 could measure without a new network is in
  [container-qualification.md](../../development/container-qualification.md#bounded-readiness-probe-on-omarchy-hp-and-a-blocked-reference-host-run-2026-10-30).
  Those are probe timings on `--network none` containers, not harness
  figures.

### Task 5: three runs at HEAD only (2026-12-03)

Took the recommended host.

- Ran twice under the built-in default and once unrestricted, because the
  targets were set without a budget and CI runs with one; the runs agree
  within 0.1 s, so the budget does not explain the miss.
- Did not run an image at `1aabf049`'s parent or at the commit before 0870,
  which the Outstanding work had suggested. The ticket asked for HEAD; the
  2026-10 Desktop A/B already settled task 2. CI went from 28 calls on
  2026-10-28 to 17 on 2026-11-30 across both the 0729 call cuts and 0870's
  bounded waits. One readiness exec and one firewall read in the recorded
  runs show the effect of the bounded waits on those two steps.
- The harness's own labels, fixtures and default-pool networks; no
  pass-through `docker` shim was needed now that the pools are free.

### Task 3: narrowed to fresh to ready, not closed (2026-12-03)

Not offered as an option.

- The 2026-10 record gave poll quantisation as the reason for all three
  start-time misses. After 0870 the reference host and CI take one
  readiness exec, warm start meets its target, and fresh to ready still
  misses, so that reason no longer holds for it. Leaving task 3 done would
  leave a miss with a wrong reason, against the merge-gate rule.
- Recorded the measured value and the likely cause (the gateway's serial
  boot) and a new decision, instead of changing the target here: the
  recommended re-baseline needs a harness field first, and this task only
  ran the harness.
- The CI "readiness polls" item under Needs verification is answered (one
  exec on both architectures) and was removed.

### Task 3: gateway and benchmark changes recorded, target unchanged (2026-12-06)

Done by efficiency item 2002, which names this task under its to-dos.

- Recorded what 2002 changed in the gateway boot and in the harness, with
  the beelink figures, under task 3. Status, Needs you and rating are
  unchanged: the fresh-to-ready target decision still needs a reference-host
  or CI run with the batched firewall, which 2002 did not make.
- Did not take the overlap option: it changes the start operation's
  ordering, and 2002's Decision 3 recommends the in-script change first.

### Task 3: fresh to ready re-baselined with the gateway's share (2026-12-06)

The user's decision of 2026-12-06, which took the recommended option.

- **Harness.** Each fresh call's duration comes from the same
  completion-based timing `stop_environment` uses, recorded alongside the
  call attribution, so the share costs no Docker call. The gateway's share
  is its whole boot step (it runs in series before the runtime's
  `docker start`; the runtime's state inspect in it is made only for the
  gateway, as in the calls target's 6) plus its create. The rest of `total`
  is the runtime's own path.
- **Number.** The gateway's share is stated as 1.2 s: the three runs'
  medians (1.13 to 1.14 s) rounded up to the next tenth, so ordinary noise
  is not a miss while 2002's 0.3 s gain cannot be given back unnoticed. The
  calls target states an exact count because calls do not vary between runs;
  times do.
- **Runs.** Three runs at the base commit, as on 2026-12-03: two under the
  built-in default and one unrestricted. The harness change is test-only, so
  the image was built at `5124c9a58` itself.

### Retired (2026-12-06)

Task 3 was the last open task. The October 29 report recovery was not a
task, and its purpose is met by later runs (Outstanding work). The open
question and the Needs verification items were carried to
`container-qualification.md`, so nothing in this file is lost.

## Constraints and rationale

- The report must stay content-free: no commands, paths or arguments, only
  counts and durations.
- Never clear global Docker or cache state to manufacture a cold run.
- Benchmark runs use a workspace-specific image, never `orkestrator-v2:latest`.

## Open questions

- Should the benchmark step fail the workflow on a miss once the targets are
  re-baselined, instead of being compared by hand?

## Needs verification

- Whether the relay copies the staged Claude home on every CI boot. It no
  longer explains the rise (about 15 ms per boot), but a boot log line or
  the relay directory's presence in a benchmark runtime would show it.
- Whether the reference host's slower `docker create` and `docker run`
  (about 170 ms and 450 ms; the whole create step, two container creates
  and three other calls, takes 0.13 s on CI x64) come from the containerd snapshotter on btrfs or the Engine
  version. It matters only if the re-baselined target is set from this
  host's create step.

## Related

- To-do 0022 (retired 2026-11-11): the source; its arm64 item. Its measurements are in
  [container-qualification.md](../../development/container-qualification.md#workload-budgets-and-the-built-in-default-2026-10-25)
- Todo 0109 (retired on 2026-11-10): the staged-input relay and the gateway seed copy, described in [container lifecycle](../../architecture/container-lifecycle.md#portable-inputs-staged-inputs) and [environment networks](../../architecture/container-lifecycle.md#environment-networks-network-policy2)
- 0728 (retired 2026-11-11, once CI passed; see [C14 staged inputs on any host uid](../../development/container-qualification.md#c14-staged-inputs-on-any-host-uid-linux-engine-2026-10-28)) (the same uid difference on CI)
- [0870-container-start-poll-quantisation.md](0870-container-start-poll-quantisation.md) (the start-time fix split from task 3)
- [Benchmark harness and regression targets](../../development/container-qualification.md#benchmarks)

## Replaces

Nothing; new on 2026-10-27, split from
to-do 0022's task analysis (retired 2026-11-11).

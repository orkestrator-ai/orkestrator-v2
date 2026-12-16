# Repository efficiency review

12 December 2026 · Orkestrator AI 2.41.2-beta · `81d6da004`

## Where to start

**Start with transcript windowing and single-environment registry reads.** Both discard most of the work they do on the larger fixtures. Both can return exactly the same data with less work and without a new wire format. For installations with many finished graph runs, tackle discovery next. It repeats even when nobody has the app open in a browser.

| Order | Opportunity | Evidence from this review | Change risk |
| --- | --- | --- | --- |
| 1 | [Stop sizing transcript rows once the window is full](#1-size-transcripts-from-the-newest-row) | 100 measurements fell to 8 for the same 7 returned rows in a prototype | Low |
| 2 | [Read one environment for a scoped registry request](#2-read-the-requested-environment-first) | 200 environments and 200 layouts decoded for 8 tabs in one environment | Low to medium |
| 3 | [Reuse graph discovery results when storage is unchanged](#3-avoid-revalidating-finished-graphs-on-every-sweep) | 21,381,790 JSON bytes parsed to schedule zero runs | Medium |
| 4 | [Scope Multi Review reads](#4-scope-multi-review-reads-to-the-environment) | Each of two independent reads decoded 1,000 rows for 10 matching reviews | Medium |
| 5 | [Separate graph actions from the display clock](#5-keep-the-clock-out-of-action-eligibility) | 15,050 activation lookups for 100 synthetic positions in one calculation | Low for collapsed views |
| 6 | [Keep output tails in a useful form](#6-stop-converting-entire-output-tails-on-small-appends) | 10 KiB of validation appends caused over 10 MiB of binary input and output at the base64 boundary | Low for stream-specific rendering, medium for retention changes |
| 7 | [Encode ACP transcripts once per save](#7-reuse-encodings-within-one-acp-save) | 512 retained messages visited 1,024 times in one simulated save | Medium |
| 8 | [Reuse the browser fixture build within a CI job](#8-build-the-component-fixture-once-per-ci-job) | Six build invocations across two engines on a successful full matrix, by inspection | Low to medium |

The order weighs frequency, evidence, scope and recovery risk. The figures count work on specified inputs. They do not establish production latency, CPU percentages or additive savings. Only item 1 has a measured alternative. The other numbers describe the current implementation.

## Findings and acceptance criteria

### 1. Size transcripts from the newest row

At the review baseline, [the shared window helper](../../packages/protocol/src/node/transcript-window.ts#L140) measured every selected message, summed the sizes, then subtracted the oldest until the array fit. It now starts at the newest message and stops when the next older row would exceed the budget. This preserves the contiguous suffix, the single-message parts and content fallback, and the exact cost of the envelope, brackets and commas.

I tried that loop in a scratch copy of the helper. With 100 messages, decimal string IDs, empty parts, a 512 KiB array budget and no envelope reserve, both versions returned deeply equal results.

| ASCII content per row | Rows returned | Baseline measurements | Newest first |
| --- | ---: | ---: | ---: |
| 1 KiB | 100 | 100 | 100 |
| 8 KiB | 63 | 100 | 64 |
| 64 KiB | 7 | 100 | 8 |

In 5,000 additional seeded cases, the complete output matched every time, including 1,110 overflow results. Measurement calls fell from 29,181 to 18,602 across that mix. This saves sizing work. [Bridge summaries](../../packages/protocol/src/node/bridge-transcript-summary.ts#L707) still construct the candidates first, and some [backend callers](../../apps/backend/src/core/native-agent/projection-parts.ts#L870) already memoize encodings. Measure those costs separately before making summarization lazy.

**Acceptance** — Add differential cases to [transcript-window.test.ts](../../packages/protocol/src/node/transcript-window.test.ts). Require identical order, omitted counts, UTF-8 tails, overflow and page cursors, including exact fits, empty input, oversized newest rows and disabled fallback. Exercise late revisions outside the live window and the [oversized page retry](../../packages/protocol/src/node/bridge-transcript-summary.ts#L887). A fitting window should cost no more than today.

### 2. Read the requested environment first

[AgentRegistry.snapshot](../../apps/backend/src/core/agent-registry.ts#L112) loads every project, environment, pane layout and coordinator workspace before applying the filters. The [environment push topic](../../apps/backend/src/core/push/environment-push-topic.ts#L358) calls [this scoped path](../../apps/backend/src/core/index.ts#L684) on registry changes and when reconciling waiting tabs. Lifecycle-only reads already skip it. A warm read for one environment among 200 decoded **200 environment rows and 200 layout rows** to return eight entries.

Use the existing [environment](../../apps/backend/src/core/storage/projects.ts#L917), [project](../../apps/backend/src/core/storage/projects.ts#L667) and [layout](../../apps/backend/src/core/storage/sessions.ts#L343) point reads when the request specifies an environment. Keep coordinator runtime IDs resolvable, including side conversations. Leave unfiltered queries on the bulk path. This avoids introducing a second cache of live activity.

**Acceptance** — At 1, 20 and 200 environments, the ordinary one-environment path should decode at most one matching layout and one environment inside the registry. Compare with filtering the full snapshot, ignoring generation time. Cover missing projects, conflicting filters, deleted and stopped environments, unreadable layouts, goals, tab order, coordinator conversations and the existing deadline for pending prompts. Keep destructive reconciliation on its strict reader.

### 3. Avoid revalidating finished graphs on every sweep

The [graph supervisor](../../apps/backend/src/core/graph/run-supervisor.ts#L93) discovers work every [30 seconds by default](../../apps/backend/src/core/workflows/supervisor.ts#L135). [Storage](../../apps/backend/src/core/storage/graph-runs.ts#L202) decodes, validates, checks plan digests and sorts the complete history. The [discovery visitor](../../apps/backend/src/core/graph/run-service.ts#L329) also recovers workspace locks and result ownership, schedules branch cleanup and retries pruning. Filtering out all finished rows would break that work.

| Finished runs, 10 per environment | Warm JSON bytes parsed per discovery | Scheduling entries |
| ---: | ---: | ---: |
| 10 | 213,790 | 0 |
| 100 | 2,137,990 | 0 |
| 1,000 | 21,381,790 | 0 |

Start with a bounded summary of an unchanged discovery, keyed by database instance and committed store revision. Retain obligations, terminal counts and IDs requiring cleanup. Re-read active and cleanup candidates whenever the visitor needs current records. Keep the initial full recovery and recheck the revision around a scan. Rebuild on a change, ambiguous revision, invalidation or overflow. Avoid retaining every compiled plan. A busy store may invalidate on each pass, so measure idle and moving histories separately before considering a per-row index.

**Acceptance** — Extend the [graph benchmark](../../apps/backend/src/core/graph/run-efficiency.bench.test.ts) with consecutive idle discoveries. Target zero completed-row decodes on the second clean pass with no cleanup due. Verify restart, failed cleanup retries, expiry of a workspace hold, over-limit history, paused runs with active work, another writer reopening a run and missed notifications. Keep the discovery interval and the startup admission barrier.

### 4. Scope Multi Review reads to the environment

[Workflow listing and worker enumeration](../../apps/backend/src/core/storage/reviews.ts#L200) both read the entire record store. The latter also serves [mailbox synchronization](../../apps/backend/src/core/storage/agent-mail-directory.ts#L271). With ten reviews per environment, one reviewing and nine completed, each warm read parsed 10, 100 and 1,000 records as the store grew. The results stayed at ten workflows and one reviewing group. A single review lookup parsed one row at all sizes.

Give [the store](../../apps/backend/src/core/storage/stores.ts#L87) an environment owner. Follow [the native-session backfill](../../apps/backend/src/core/storage/stores.ts#L829) and include unowned rows until their ownership is proven, including writes from older builds. Preserve the stored **key** alongside each value. The current owner helper returns only values, while review validation checks the ID against its key. Start with read-only listings. Keep global discovery, launch exclusion, leases and deletion on their existing paths.

**Acceptance** — After backfill, each scoped query should decode only its ten rows on the fixture. Check legacy documents, mismatched keys, unreadable rows, older writers, order on tied timestamps and mailbox retirement after a phase change. A warm cache can still scan owner metadata, so count decoded rows separately from index work.

### 5. Keep the clock out of action eligibility

[GraphRunTab](../../apps/web/src/components/graph-run/GraphRunTab.tsx#L298) already memoizes its model. While an active tab has running nodes, a one-second clock still [builds actions, menus and views for every node](../../apps/web/src/components/graph-run/GraphRunTab.tsx#L467), even when the graph is collapsed. [Action eligibility](../../apps/web/src/components/graph-run/graph-run-actions.ts#L60) calls [restart checks](../../packages/protocol/src/graphs/run-rewind.ts#L210) that search the activation list for the selected key and for a later attempt. Calling the action helper once per distinct completed position produced 155 indexed activation reads at 10 positions, 15,050 at 100 and 240,200 at 400. This is a synthetic helper stress test, independent of template admission limits and browser frame rates.

Build only the selected inspector view while collapsed. [PipelineFlowView](../../apps/web/src/components/build-pipeline/PipelineFlowView.tsx#L609) has the same hidden work. Keep overview counts and live durations correct. For expanded graphs, compute action descriptions once per changed run, expansion state and available controls. Bind handlers to the current selection and revision. If large updates still stall, index activations and latest attempts once per run in the shared rules.

**Acceptance** — Count action calculations on clock-only ticks. Compare every action and disabled reason against [the current rules](../../apps/web/src/components/graph-run/graph-run-actions.test.ts), especially retry, superseded attempts and workspace isolation. Test collapse, selection, keyboard menus, live elapsed time, scroll restoration and stale actions after a remote change. Keep backend validation authoritative.

### 6. Stop converting entire output tails on small appends

**Validation console.** [The merge helper](../../apps/web/src/components/review/validation-output-merge.ts#L52) decodes the existing tail and delta, concatenates them and encodes the retained bytes. With both streams at the [512 KiB limit](../../packages/protocol/src/review-validation.ts#L137), ten 1 KiB stdout appends caused 5,253,120 bytes of decoded output and 5,242,880 bytes of encoder input. That excludes display work. The merge retained the stderr object, yet [both display calculations](../../apps/web/src/components/review/ReviewValidationStatus.tsx#L227) depend on the entire output object.

First, depend on each stream independently. Then profile a modal-local bounded byte buffer that decodes only incoming base64 and derives display text from retained bytes. Preserve the existing network shape, stream offsets, anchor check, result identity and one authoritative retry on a gap. Test a split Unicode character, ANSI sequence, rotation, simultaneous streams, reopen and copy. Avoid caching a second complete copy of the output.

**Expanded tool output.** [The client](../../apps/web/src/lib/chat/tool-output-tail.ts#L104) recounts the held string on append, render and history reads. Maintain a local UTF-8 byte count as chunks arrive and leave, and search only the next 4,096 characters when looking for a trim boundary. On the [shared range reader](../../packages/protocol/src/native-agent-tool-output.ts#L119), a valid forward read hashes the old prefix to validate the anchor and then hashes it again to create the new one. For a 1 MiB cursor and a 32 KiB append this is 2,129,920 hash iterations. Continue from the **locally verified** prefix state to reduce that to 1,081,344. The full string encoding still costs work. Never trust a supplied hash without validation. A backward read can name a later anchor than its cursor, so keep that case distinct. Test same-length rewrites, bad anchors, split UTF-8, resets and late replies after switching sessions.

### 7. Reuse encodings within one ACP save

[ACP persistence](../../bridges/acp-bridge/src/acp-persist-writer.ts#L71) originally serialized metadata and every session's message array to allocate space. [The writer](../../bridges/acp-bridge/src/acp-persist-writer.ts#L386) serialized the resulting snapshot again. It now encodes each session's metadata and each transcript row once per save, reuses those encodings when the file fits and falls back to fair windowing on overflow. Retained encodings never exceed the file limit, and at most one more metadata record or row is live beside them. A fixture with eight sessions and 64 messages of 8 KiB each retained all 512 messages. Each was visited once for sizing and once for output, producing 4,213,557 bytes including the newline. Streaming can trigger this path [once per second](../../bridges/acp-bridge/src/acp-persist-writer.ts#L330), alongside mandatory saves.

Reuse encoded message arrays **within the same save** while their combined bytes fit a fixed scratch limit. Fall back to the existing windowing path when over budget. [Pi's serializer](../../bridges/pi-bridge/src/persistence.ts#L187) illustrates assembling an envelope from encoded pieces. Keep ACP's own fair allocation, truncation reserve and journal rules. Avoid a cross-save cache of mutable rows.

**Acceptance** — Compare output byte for byte under the cap and compare restored state, omission counts and refusal behavior across the cap. Measure peak memory alongside serialization visits. Preserve close exclusion, mandatory publication order, final flush and restart recovery for Grok and Antigravity. Reject a faster implementation that builds an unbounded intermediate string.

### 8. Build the component fixture once per CI job

The [mobile shell matrix](../../.github/workflows/ci.yml#L174) runs Chromium and WebKit. Each [successful job](../../.github/workflows/ci.yml#L285) separately invokes the component config for mobile input, overview scrolling and inspector preservation. The [default fixture server](../../e2e/playwright.config.ts#L47) builds a fresh fixture and starts preview for each invocation. This gives three builds per engine. One build per job would remove **four of six** on the successful path. The separate interaction timing probe is outside this count.

Use one invocation with explicit per-spec selection, or retain separate steps and let them serve a job-private immutable build with verified identity. The first is simpler if it preserves selection. The second preserves individual checks and the existing browser-cache save point. Prefer the latter if exact test selection is hard to express.

**Acceptance** — Compare the complete test ID lists per engine and viewport before and after. The overview grep applies only to the two flow specs. Preserve one worker, server identity and liveness checks, isolated ports and directories, failure traces and job status. Measure build count, job duration and runner minutes before adopting.

**Adopted (2026-12-12): separate steps sharing one job-private build** (`scripts/build-component-fixture.sh`). The paired local runs below executed the CI path on one 16-core Linux host. The candidate ran the build script through `test:logged` with the job's 120 s deadline, then the three selections in `prebuilt` mode. The baseline ran the same three selections in the default build mode. Both had a warm dependency and Vite cache. The timings cover only these steps. Installation, cache restore and save, and job queueing are excluded.

| Run | Engine | Fixture builds observed | Build step | Build and three selections |
| --- | --- | ---: | ---: | ---: |
| Baseline | Chromium | 3 | — | 52.78 s |
| Candidate | Chromium | 1 | 3.76 s | 47.93 s |
| Baseline | WebKit | 3 | — | 19.61 s |
| Candidate | WebKit | 1 | 2.68 s | 14.84 s |

Builds were counted from a warning that each Vite build prints once. Both Chromium arms passed with the same counts: 6 passed and 6 skipped for mobile input, 4 for overview scroll and 14 for the inspector. WebKit cannot launch on this host ("Host system is missing dependencies to run browsers") in either arm. Its rows therefore cover the builds, preview start-up and global setup, including the digest check, but no spec. The summed step time across both engines fell from 72.39 s to 62.77 s. Earlier, the implementing worker compared all 60 selected test IDs by file, engine and viewport and found them identical. Its two timed local pairs summed 1.84 to 1.86 and 6.63 to 6.05 runner minutes on a host whose load varied.

Hosted job durations and billed runner minutes still need a pair of GitHub Actions runs. The CI workflow runs only for pull requests and pushes to `main`. Compare the pull request's `mobile-shell-browser` jobs with the latest successful `main` run that used the same cache state.

## Additional opportunities to measure

These are narrower paths or changes with a cost trade-off. Profile them before committing to a redesign.

| Area | Evidence and proposed experiment | Guardrail |
| --- | --- | --- |
| Desktop capture | [Comparable bitmaps](../../apps/desktop/electron/browser-preview-capture-image.ts#L203) formerly wrapped each returned [Buffer](../../apps/desktop/electron/browser-preview-capture-page.ts#L42) in another copy. At 2,000 × 2,000 × 4 bytes, two copies total 32,000,000 bytes. The helper now passes the originals directly to the synchronous [read-only comparison](../../packages/protocol/src/web-annotations-diff.ts#L209). See the [peak memory, main-thread timing and parity results](../development/capture-bitmap-benchmark.md). | Verify stable, independent buffers across both captures and resized images. Leave the separate mutation for redaction masks alone. Compare identical, moving, multiscale and timed-out samples. |
| Usage history | At baseline a [report cache miss](../../apps/backend/src/core/usage-history-store.ts#L428) built an array of parsed records alongside serialized rows. The [20,000-row comparison](2026-12-12-usage-history.md) found incremental aggregation reduced peak live heap by 45–49% with longer median query times. | Keep whole-recording start date, platform options and newest labels across filters. The serialized list still allocates. Preserve the existing report cache and consistent read. |
| Toolchain startup | [Pi bundles](../../packages/toolchain/src/manifest.ts#L657) have 208 auxiliary files per listed platform. At baseline, the bundle walk and stamp lookup read metadata separately. [The follow-up benchmark](2026-12-12-pi-verification.md) measured 416 fewer reads per startup by sharing each initial observation. | Count metadata calls on warm and cold starts. Keep post-hash checks, periodic full verification, signature handling, symlink rejection and invalidation on replacement. |
| CLI receipts | [run receipts](../../packages/cli/src/client/commands/run.ts#L266) defaults to 50 results. [The reader](../../packages/cli/src/client/receipts.ts#L125) checks and reads every candidate serially across installations. Compare a small bounded pool against serial reads at 50 and 1,000 files. | Keep stable ordering on equal timestamps, sort by validated `updatedAt`, preserve invalid-file handling and the size cap. File modification time cannot prove which receipts are newest. Leave mutation admission untouched. |
| Docker build | [The bridge stage](../../docker/Dockerfile#L37) copies the whole protocol tree before all five builds. [The ignore file](../../.dockerignore) admits contract history and unit tests. Tracked files include 1,223 contract files (4,952,140 bytes), 375 protocol test files (3,627,053 bytes) and 506 bridge test files (8,594,711 bytes). Test excluding proven build-independent inputs, then compare cache hits after a test-only edit. | These are source sizes, not delivered image or network savings. Prove the build and vendor dependency closure, compare runtime contents on both architectures and run image smoke checks. Keep frozen manifests, patches and required fixtures. |
| Terminal launch | [Every tmux start](../../apps/backend/src/core/tmux/session-manager.ts#L345) runs separate executable, version and help probes. [Measured below](#simultaneous-tmux-launches). Four simultaneous tabs still issued 16 reads with sharing enabled. | Keep capability checks, errors and resume decisions per tab. Never share across environments or persist failures. Leave hook handling, background liveness and permission decisions intact. |

### Simultaneous tmux launches

**Drop in-flight sharing under the current lock.** The [start command](../../apps/backend/src/core/tmux/commands.ts#L312) holds the environment's install lock from before hook installation through the final liveness check. The next tab enters after every eligible read has settled. Different environments can overlap but must stay independent. Keeping completed results for queued starts would violate freshness. Shortening the lock would require a separate design for start, stop and teardown races.

The [benchmark](../../apps/backend/src/core/tmux/launch-probes.test.ts) ran on Linux with Bun 1.4.4 at `1df104514` (tmux sources identical to `81d6da004`). Each row gives the median elapsed time across 11 batches per mode, alternating which mode ran first. Timing starts before dispatch and ends when all commands return running status or reject. Retries are outside the timing window.

| Simultaneous starts | Outcome | Baseline reads | Shared reads | Baseline ms | Shared ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 1 fresh | Running | 4 | 4 | 20.65 | 20.67 |
| 4 fresh and resumed (2 each) | Running | 16 | 16 | 82.10 | 82.40 |
| 1 fresh | Version failed | 3 | 3 | 15.48 | 15.49 |
| 4 fresh and resumed (2 each) | Version failed | 12 | 12 | 61.31 | 61.41 |

Each successful tab ran `which tmux`, a pinned executable check, version and help once each. A nonzero version exit skipped help and returned the same missing-CLI error in both modes. A one-off failure let the next queued start and a retry succeed. The fixture checked hook settings, launch flags, permission mode, polling handoff and independent liveness answers.

As a positive control, two sessions entering directly after hook installation bypassed the lock and reduced eight reads to four. With identical help missing `--resume`, only the resumed tab failed. Retrying with updated help succeeded. A shared spawn error reached both callers and a retry repeated the reads.

These controls check the benchmark harness, not production isolation. No production code shares probes: the pending-read map exists only in the fixture, keyed by environment, runtime generation, executable, a configuration label and invocation arguments, and removed on success or rejection. The configuration label never reaches production code. The controls show the saving a sharing layer could make outside the lock and that the production capability checks and error paths stay per tab behind it. They cannot show that a production key is correct or that failed probes are dropped. If sharing is adopted, test its keying and failure handling against the production implementation.

The fixture pre-registers sessions and models runtime and configuration with fixed identities. It uses in-memory hook files, fake command responses and a 5 ms delay per eligible read. The separate thinking-display check, writes and liveness calls stay per tab and outside the read counts. Polling is stubbed after launch. These timings include timer noise and exclude real process, Docker, provider and prompt readiness costs. The decisive result is zero avoided reads under the real lock. Revisit if the lock scope changes.

Run from the repository root. Each output pair lists baseline then sharing. Without the environment variable the tests yield once per read and check behavior without timing thresholds.

```bash
ORK_BENCH_TMUX_PROBES=1 mise run test:logged -- --name tmux-probes --show-output -- bun test --cwd apps/backend --preload ../../tests/setup-node.ts ./src/core/tmux/launch-probes.test.ts --parallel=1
```

## Optimizations worth keeping

- **Native sessions.** The efficiency harness saw one projected serialization for a one-row update, zero for an unchanged read, and one frontend tail visit with either 0 or 8 MiB of earlier history. A 100-session activity sweep took two batch requests. The 102-request fallback fixture represents [a bridge below normal support](../../apps/backend/src/core/http-bridge/activity-batch.ts#L16). Keep recovery behavior and focus on the changed-window costs above.
- **Background work.** The recurring-work model counted 1.8 simulated spawns per idle minute on a container tab with its hook and session-close signals armed, against 59.8 without signals. Those are different capabilities. Extending the longest sleep to all tabs could delay detection of an exit. Preserve the fallback, measure signal coverage and keep [freshness budgets](../architecture/recurring-work.md#latency-budgets).
- **Network and mobile.** The [network review](2026-12-11-network-bytes-review.md) already covers transport, packaging and persistent mobile caching. The [CLI follower](../../packages/cli/src/client/commands/transcript-follow.ts#L37) already uses a cursor. Keep the [iOS shell's session boundaries](../../apps/ios/OrkestratorMobile/Views/RemoteWebView.swift#L244) and the [public site's cancellation on unmount](../../apps/web-public/src/LandingPage.tsx#L260). No evidence here justifies longer-lived private data, weaker verification or another transport.

## Scope, evidence and rollout

I inventoried all **14,546 tracked files** and searched a subset of **4,950 source and script paths** for repeated scans, serialization, copies, timers and I/O. This included backend, web, public web, desktop, iOS, five bridges, protocol, CLI, toolchain, Docker and scripts. I inspected selected tests, CI workflows, architecture notes, existing work and callers directly. This is a repository-wide review by subsystem, with deeper checks on the paths above. I did not read every line or profile every platform.

The two repository harnesses completed on macOS arm64 with Bun 1.4.4. Reproduce from this revision with a fresh output name.

```sh
mise run test:logged -- --name efficiency-review -- mise run efficiency:baseline -- --run-id review-7465a6c5
mise run test:logged -- --name recurring-review -- bun apps/backend/scripts/recurring-baseline.ts --out output/benchmarks/recurring-review-7465a6c5.json
```

- [Efficiency baseline](../development/efficiency-harness.md) — 18 workloads, 79 supported cases out of 81, seven repetitions. The harness marked the retired sync-v1 joined refresh and its OpenCode tiny-output cursor case unsupported. System I/O counters were unavailable. Use the full workload names because the pipeline-pass and row-store results both start with `p-`.
- [Recurring baseline](../development/testing-guide.md#recurring-work-harness) — 15 environment scenarios plus observation, workflow and tmux models on a manual clock. Fake process and provider counts do not measure live machine performance.
- **Targeted probes** — Four scratch drivers ran under `mise run test:logged` in ignored `output/benchmarks/`. The row and registry probes seeded temporary SQLite stores via [test support](../../apps/backend/src/core/storage/test-support.ts), warmed each call and counted matching top-level JSON parses and input bytes on the next call. Graph records used the [build-pipeline-loop fixture](../../apps/backend/src/core/graph/run-test-support.ts#L42), revision 1, complete, no activations. The registry had one project, eight native tabs per layout and no live provider. The paths probe counted message visits via non-enumerable `toJSON`, indexed array reads via a proxy, and binary lengths at the validation merge's base64 calls. The comparison probe used seed 7465, 0–24 messages, 0–5 parts each, escaped and multibyte text, lone surrogates, tail limits, varied reserves and budgets around exact fits. The prototype changed only the sizing loop in an isolated copy. These probes and raw outputs are local review evidence, outside the tracked change.

**Rollout** — Land independent changes with their owning regression tests. Repeat measurements with the same inputs and compare complete outputs. For user-facing work, verify desktop and narrow layouts, switch away during activity, return and reload. Check pending prompts, completion, earlier history and working controls. Record wall time, peak memory and interaction latency on an isolated profile before claiming a speedup. Revert any change that worsens freshness, memory bounds, recovery or correctness. No live accounts, provider turns, production data, Docker runs, CI jobs or native-device measurements were used in this review.

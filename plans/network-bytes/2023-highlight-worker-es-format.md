---
id: 2023
title: "Renderer: the highlight worker loads grammars on demand"
phase: 2
plan: "A-7"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 2023 · Renderer: the highlight worker loads grammars on demand

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-7)
- **Depends on:** none
- **Batch:** renderer build, with [1004](1004-compress-ttf-static-files.md), [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/lib/chat/highlighter/highlight.worker.ts`, `apps/web/vite.config.ts`, the content security policy. Read first: [renderer-security.md](../../docs/architecture/renderer-security.md), [rich-transcripts.md](../../docs/architecture/rich-transcripts.md).

## Goal

The worker downloads the grammars a transcript uses, not all eighteen.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-7 | The highlight worker bundles all 18 grammars because no worker format is set. | `apps/web/src/lib/chat/highlighter/highlight.worker.ts:22-39`; `apps/web/vite.config.ts` | 265,017 B brotli against 195,069 B without them (computed) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] Set `worker: { format: "es" }` and confirm the grammars become separate chunks.
- [ ] Check the worker and its dynamic imports against the content security policy in the browser and in packaged Electron.
- [ ] Read the current Vite documentation for worker options before changing them.

## Tests

- [ ] A build test: the worker entry is under a pinned size and grammar chunks exist.
- [ ] A code block in a language not yet loaded is highlighted after its grammar arrives.

## Invariants to keep

- The content security policy is not loosened.
- A grammar that fails to load leaves the block as plain text, never an error.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [ ] The worker's first download is about 195 KB brotli or less, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow); `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

None yet.

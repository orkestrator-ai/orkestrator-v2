---
id: 3012
title: "Editor: decide whether TypeScript files need Monaco's TypeScript worker"
phase: 3
plan: "A-4"
status: not-started
depends_on: []
blocked_by: ""
owner: ""
branch: ""
pr: ""
updated: 2026-12-11
---

# 3012 · Editor: decide whether TypeScript files need Monaco's TypeScript worker

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-4)
- **Depends on:** none
- **Batch:** renderer build, with [1004](1004-compress-ttf-static-files.md), [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web/src/components/terminal/MonacoFileEditor.tsx`. Read first: [renderer-security.md](../../docs/architecture/renderer-security.md).

## Goal

A product decision is recorded, and if completions are not wanted the 1 MB worker is no longer fetched.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| A-4 | Opening any TypeScript or JavaScript file fetches Monaco's TypeScript worker although validation is off. | `apps/web/src/components/terminal/MonacoFileEditor.tsx:31-43` | 1,042,009 B brotli, once per cache (measured) | reported; a product decision, not a free saving |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [ ] Re-open each cited site on the current tree and record drift in Notes.
- [ ] List what the worker provides in this editor with validation off (completions, hover, outline, formatting).
- [ ] Present the decision below to the user with that list.
- [ ] If the answer is the plain grammar, register TypeScript and JavaScript with the tokenizer only and drop the worker from the build.

## Tests

- [ ] Opening a `.ts` file issues no request for the TypeScript worker.
- [ ] Syntax colouring for TypeScript and JavaScript is unchanged.

## Invariants to keep

- No editor feature is removed without the recorded decision.

## Decisions

1. **Does the file editor need single-file completions for TypeScript and JavaScript.**
   - **Ask the user; default to keeping the worker (recommended)**. Pros: no loss of function without a decision, which is the review's own rule. Cons: the 1 MB stays until someone decides.
   - Drop the worker. Pros: 1 MB less per cold cache for anyone who opens a `.ts` file. Cons: loses completions and hover in the editor.
   - Load it only on a completion request. Pros: keeps the feature and defers the cost. Cons: a pause of one download before the first completion.

## Done when

- [ ] The decision is recorded in this ticket, and the build matches it.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow `AGENTS.md`, "Choosing validation for a change".

## Needs live evidence or user approval

- This is a product decision reserved to the user.

## Notes

None yet.

---
id: 3012
title: "Editor: decide whether TypeScript files need Monaco's TypeScript worker"
phase: 3
plan: "A-4"
status: blocked
depends_on: []
blocked_by: "user decision: keep, drop or defer the TypeScript worker (figures in Notes)"
owner: "pipeline 87be225a (renderer build)"
branch: "network-bytes-renderer-957f8feef21b-r1"
pr: ""
updated: 2026-12-12
---

# 3012 · Editor: decide whether TypeScript files need Monaco's TypeScript worker

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-4)
- **Depends on:** none
- **Batch:** renderer build, with [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3006](3006-stable-chunk-names-across-releases.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] List what the worker provides in this editor with validation off (completions, hover, outline, formatting).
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

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- This is a product decision reserved to the user.

## Notes

### 2026-12-12, renderer build batch: figures recorded, waiting on the user

The batch's brief left this ticket out of the code change: record the
figures and a recommendation, and leave the decision to the user. Nothing
in the editor or the build changed for it. It stays `blocked` until the
user answers the decision above.

**Drift.** None. `MonacoFileEditor.tsx:31-44` (`disableMonacoFileDiagnostics`)
still turns off semantic and syntax validation for TypeScript and
JavaScript and nothing else. `src/lib/monaco-loader.ts:45` and `:97` still
map the `typescript` label to `monaco-editor/language/typescript/ts.worker?worker`.
No code changes Monaco's TypeScript `modeConfiguration`, inlay hints,
compiler options or extra libraries, so Monaco's defaults apply.

**Size** (production build after 2020-2023 and 3006, brotli quality 11).
The worker is one 6,927,851 B file plus a 137 B wrapper: 6,927,988 B,
1,042,085 B brotli (the report measured 1,042,009). [2023](2023-highlight-worker-es-format.md)
made Monaco's workers ES modules, which did not change this file: it
imports nothing on demand. It is fetched once per browser cache, the first
time a TypeScript or JavaScript file opens in the editor, and again after
any release that changes it. [3006](3006-stable-chunk-names-across-releases.md)
keeps its name stable across releases that do not touch Monaco.

**What the worker provides here with validation off.** Monaco 0.57's
`tsMode.js` registers these providers, all backed by the worker and all on
by default:

- completions;
- signature help;
- hover (type and documentation);
- highlighting other occurrences of a symbol;
- go to definition and find references, within the open model;
- document symbols (the outline and breadcrumbs);
- rename;
- range and on-type formatting;
- code actions.

Inlay hints are registered but off by default. With validation off it
reports no diagnostics. Syntax colouring does not use the worker: it comes
from Monaco's tokenizer grammars (`monaco-languages`, ticket 2022), so it
would be the same without it.

**Recommendation.** Keep the worker (the default) unless the user says the
file editor does not need completions, hover and the outline for
TypeScript and JavaScript. If they do not, the cheapest change is "drop
the worker", saving 1,042,085 B brotli on the first TypeScript or
JavaScript file per cache. "Load it on the first completion request" keeps
the features but delays the first completion by one download.

**Not done.** The decision has not been put to the user: this pipeline
stage cannot ask. That box, the build change and its tests stay open.

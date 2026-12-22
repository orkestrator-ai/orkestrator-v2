---
id: 2023
title: "Renderer: the highlight worker loads grammars on demand"
phase: 2
plan: "A-7"
status: done
depends_on: []
blocked_by: ""
owner: "pipeline 87be225a (renderer build)"
branch: "network-bytes-renderer-957f8feef21b-r1"
pr: "renderer build batch (opened by its pipeline)"
updated: 2026-12-12
---

# 2023 · Renderer: the highlight worker loads grammars on demand

- **Report:** [A. What a client downloads](../../docs/reports/2026-12-11-network-bytes-review.md#a-what-a-client-downloads) (A-7)
- **Depends on:** none
- **Batch:** renderer build, with [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [3006](3006-stable-chunk-names-across-releases.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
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

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Set `worker: { format: "es" }` and confirm the grammars become separate chunks.
- [x] Check the worker and its dynamic imports against the content security policy in the browser and in packaged Electron.
- [x] Read the current Vite documentation for worker options before changing them.

## Tests

- [x] A build test: the worker entry is under a pinned size and grammar chunks exist.
- [x] A code block in a language not yet loaded is highlighted after its grammar arrives.

## Invariants to keep

- The content security policy is not loosened.
- A grammar that fails to load leaves the block as plain text, never an error.

## Decisions

No material decisions: the change has one sensible form.

## Done when

- [x] The worker's first download is about 195 KB brotli or less, with figures in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow); `mise run test:agent:electron` (Electron main, preload or IPC). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

### 2026-12-12, renderer build batch

**Drift.** None in the cited code. `highlight.worker.ts:22-39` still maps
the eighteen languages to `import()` calls. `vite.config.ts` set no
`worker` options, so Vite's default `iife` format inlined every grammar,
both themes and the Oniguruma WASM into one 1,479,656 B file (265,017 B
brotli). One description was wrong:
`docs/architecture/rich-transcripts.md` said per-language chunks "would
need ES module workers, which the packaged `file://` renderer cannot load".
The highlighter was already constructed with `type: "module"`, and the
checks below load an ES worker from `file://` in Electron. That paragraph
now describes the ES worker.

**Documentation read.** Vite 8.3 worker options (context7,
`/vitejs/vite/v8.3.5`): `worker.format` is `'es' | 'iife'`, default
`'iife'`. `worker.plugins` and `worker.rolldownOptions` are separate from
the main build, so the startup and lazy chunk groups do not apply to
workers.

**What changed.**

- `worker: { format: "es" }` in `apps/web/vite.config.ts`.
- The same in `apps/web/vite.fixture.config.ts`, so the component suite
  builds workers the way the renderer does (its dev server already served
  them as modules).
- Monaco's `?worker` imports follow the format; `e2e/MonacoRuntime.spec.ts`,
  which starts every Vite worker route, passes.

**Sizes** (brotli quality 11):

| | Requests | Bytes | Brotli |
| --- | --- | --- | --- |
| Before: the worker, everything inlined | 1 | 1,479,656 | 265,017 |
| After: the worker entry | 1 | 115,336 | 32,477 |
| After: entry and Oniguruma engine (`wasm-*.js`), loaded on the first request | 2 | 327,304 | 190,389 |
| After: first TypeScript block, dark theme (adds grammar and theme) | 4 | 509,779 | 204,037 |
| After: first Python block, dark theme | 4 | 408,651 | 200,176 |

Each further language is one chunk, from 588 B (diff) to 11,950 B (jsx)
brotli. The worker's first download is the entry and the engine,
190,389 B (under the 195,069 B the report computed). A first highlighted
block adds its grammar and theme, about 10 KB more.

**Content security policy.** Not changed. Three production-build checks
(scripts under the git-ignored `output/network-bytes/`, not committed):

- Served on loopback with the gateway's header policy: the worker tokenised
  Python and Rust, fetching only the engine, those two grammars and the dark
  theme. No CSP report.
- Loaded with `loadFile` in Electron 45, run with
  `--ozone-platform=headless`. It used the main window's `sandbox` and
  `contextIsolation`, from `file://` with the `<meta>` policy, as the
  packaged app loads `resources/web` (outside the asar). Same result, no
  refusal.
- A grammar fetch that fails leaves the block as plain text with a retry,
  and the worker keeps serving the other blocks (browser test below).

**Tests.**

- The shipping Electron security spec runs the emitted highlight worker and
  Monaco worker constructors from the packaged `file://` window under its CSP.
- `src/lib/renderer-build-output.integration.test.ts`: the worker entry is
  under 150,000 B and 45,000 B brotli, and fetches at least 21 chunks on
  demand (18 grammars, 2 themes, the engine).
- `e2e/CodeHighlighting.spec.ts` with its fixture
  `e2e/fixture/CodeHighlightingFixture.tsx`:
  - a Python block is highlighted after fetching only the Python grammar;
  - a Rust block added later fetches the Rust grammar once and is
    highlighted;
  - a Go block whose grammar fetch fails stays plain text, with no page
    error.

  The spec fails on both counts with the `iife` format, which was checked.

**Not run.** `mise run test:agent:electron`: this host has no X server or
`xvfb-run`, and those specs open real windows. The headless Electron check
above covers the worker's `file://` load. The hosted client
(`apps/web-public`) has its own Vite config and was left on the default
format; it is outside this ticket's area.

---
id: 3006
title: "Renderer: a release does not rename chunks whose bytes did not change"
phase: 3
plan: "R-2"
status: done
depends_on: []
blocked_by: ""
owner: "pipeline 87be225a (renderer build)"
branch: "network-bytes-renderer-957f8feef21b-r1"
pr: "renderer build batch (opened by its pipeline)"
updated: 2026-12-12
---

# 3006 · Renderer: a release does not rename chunks whose bytes did not change

- **Report:** [R. Releases, toolchains and the container image](../../docs/reports/2026-12-11-network-bytes-review.md#r-releases-toolchains-and-the-container-image) (R-2)
- **Depends on:** none
- **Batch:** renderer build, with [2020](2020-split-terminal-font-text-and-icons.md), [2021](2021-settings-page-split-by-section.md), [2022](2022-merge-micro-chunks.md), [2023](2023-highlight-worker-es-format.md), [3012](3012-monaco-typescript-worker-on-demand.md). See the [index](0000-index.md#batches).
- **Size:** M
- **Area:** `apps/web/vite.config.ts`, `apps/web/vite-plugin-startup-chunks.ts`. Read first: [host-updates.md](../../docs/architecture/host-updates.md), [releasing.md](../../docs/development/releasing.md).

## Goal

After an update, a browser re-downloads the chunks that changed and keeps the rest.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| R-2 | 83 chunks were identical between two versions except for the hashed names they import. `startup-app` holds the version string and changes every release; `startup-shared`, `startup-vendor` and Monaco's `editor.api` (550,975 B) and `vs` (254,778 B) each import something from it, so their names change too. There were 66 release bumps in 60 days. | `apps/web/vite-plugin-startup-chunks.ts`; build output | 1,067,692 B brotli re-downloaded per release for no content change (measured between 2.40.2-beta and `69d101351`) | reported |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Script the comparison: build two commits that differ only in version and list chunks whose content is equal but whose name differs. This is the baseline and the test.
- [x] Put the boot closure's third-party modules and the preload helper in a chunk with no first-party import.
- [x] Give the lazy libraries (xterm, Tiptap, xyflow, Monaco) groups that import only vendor chunks.
- [x] Keep the version string in the smallest chunk that needs it.

## Tests

- [x] A version-only change renames at most the chunks that hold first-party code touched by it, pinned by count and bytes.
- [x] The startup closure's request count is recorded and at most one above today's six.

## Invariants to keep

- File names stay content-hashed: a changed chunk always gets a new name.
- The startup closure's size does not grow by more than the new chunk's overhead.

## Decisions

1. **One more startup request for stable vendor names.**
   - **Accept it (recommended)**. Pros: about 1 MB less per release for every remote client, 66 times in 60 days. Cons: trades against the round-trip goal in the startup-chunks plugin.
   - Keep six requests. Pros: the plugin's goal stands. Cons: every release re-downloads Monaco and the vendor chunks.

## Done when

- [x] The version-only comparison shows under 100 KB brotli of renamed-but-equal chunks, with the list in Notes.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- Nothing beyond the tests above.

## Notes

### 2026-12-12, renderer build batch

**Drift.** The report's mechanism holds on the current tree. `startup-app`
held the version (`src/lib/app-version.ts` imported `package.json`).
`startup-shared` holds the preload map for `main.tsx`'s `import()` of the
renderer, which names `startup-app`. `startup-vendor` and Monaco's `vs`
imported `startup-shared`, and `editor.api` imported `startup-vendor`.

The counts are larger than the report's: after 2020-2023, a version-only
release renamed 133 chunks whose bytes had not changed (2,810,210 B
brotli). On `ba5c2c8e3` it was 231 chunks (2,754,353 B); the report counted
83 (1,067,692 B). xterm, Tiptap, xyflow and the Markdown stack (unified,
micromark) were not chunks of their own at all. They sat inside first-party
chunks: `MarkdownEditorTab` was 98 % Tiptap and ProseMirror,
`terminal-geometry-owner` 96 % xterm, `CodeBlockViewer` 94 % Markdown
libraries and `GraphDesignerTab` 40 % xyflow. Their bytes were renamed with
every first-party change.

**The comparison is scripted.** `bun scripts/build-size-report.ts
--compare-version --compare-edit` builds the renderer three times:

- as is;
- with only the version changed (`index.html` and `package.json`);
- with one statement appended to `src/App.tsx`, the smallest release that
  touches startup code.

It lists the chunks whose name changed while their bytes did not, and the
chunks that really changed.

**What changed.**

- **The version is in `index.html`, not in a chunk.**
  `apps/web/vite-plugin-bundled-version.ts` writes
  `<meta name="orkestrator-version">` into the document, and
  `src/lib/app-version.ts` reads it in a production build. Dev servers and
  Bun's tests read `package.json`, a branch the build removes; a build test
  checks no script holds the version.
  - The hosted client (`apps/web-public`) uses the same plugin, since it
    builds the same module.
  - The document is served `no-cache` and fetched on every launch anyway.
- **`startup-shared-vendor`, a fourth startup group.** It holds the
  third-party and tool-generated (`\0`) modules of the shared boot
  closure, Vite's preload helper among them. It imports no first-party
  chunk, so neither does `startup-vendor` or any library that imports it.
  `STARTUP_CHUNK_LIMIT` is 7, from 6.
- **`<chunk>-vendor` library chunks** (`vite-plugin-lazy-chunks.ts`,
  `lazyLibraryChunks`). The third-party part of an on-demand chunk that
  also holds first-party code moves to a chunk of its own, named after it,
  when that part is at least 20 KB rendered.
  - This build makes nine: `MarkdownEditorTab`, `terminal-geometry-owner`,
    `GraphDesignerTab`, `CodeBlockViewer`, `ChartFenceBlock`,
    `NativeMessage`, `SettingsPage`, `TerminalPortalHost` and
    `monaco-loader`.
  - Monaco needed no group: once the preload helper left `startup-shared`,
    its chunks import only vendor chunks.

**Sizes** (brotli quality 11):

| | Renamed, bytes unchanged | Brotli | Really changed |
| --- | --- | --- | --- |
| Version-only release, before | 133 chunks | 2,810,210 | `startup-app` (445,699) |
| Version-only release, after | 0 | 0 | none (`index.html` only) |
| One-line startup change, version moved but no vendor split | 133 chunks, Monaco and vendor included | 2,809,752 | `startup-app` |
| One-line startup change, after | 119 chunks, all first-party | 1,364,977 | `startup-app` (445,033) |

The 119 left are first-party chunks that import `startup-app` or
`startup-shared`. A first-party change has to rename them: Rolldown has no
import map, so a chunk's name follows the names it imports.

Startup is seven script chunks plus the stylesheet, 8 requests (7 before),
2,899,522 B and 662,963 B brotli (663,250 after 2022). Other figures after
this ticket:

- 151 chunks, 50 under 10 KB (2022's bound of 60 still holds);
- idle Settings preload: 11 requests, 217,213 B brotli;
- project screen: 47 requests, 606,246 B brotli.

**Decisions.**

1. **Where the version lives.**
   - **`index.html` (implemented).** Pros: a version-only release renames
     nothing, and the document is fetched on every launch anyway. Cons: a
     production build reads the version from the DOM, and a document
     without the tag reports `0.0.0`; both index documents get the plugin,
     and tests pin it.
   - The smallest chunk that needs it (the ticket's wording). Pros: no
     runtime read. Cons: `startup-app` imports that chunk, so its name and
     everything after it still change every release.

   This is why the work item is ticked in this form.
2. **One more startup request for stable vendor names.** Accepted, as the
   ticket recommends: seven script chunks, one above six.
3. **Library groups.**
   - **A rule derived from the default split (implemented).** Pros: one
     rule covers xterm, Tiptap, xyflow and the Markdown stack, and any
     library added later. Cons: more chunks; the 20 KB floor keeps small
     parts in place so the small-chunk count stays under 60.
   - Named groups per library. Pros: explicit. Cons: misses libraries
     nobody listed, and each group needs its own dependency rules.

**Tests.**

- `src/lib/renderer-build-output.integration.test.ts`, three builds:
  - a version-only release renames no chunk, changes none, and no script
    holds the version;
  - a one-line startup change really changes only `startup-app` and
    renames no third-party chunk;
  - the startup closure is at most seven script chunks.
- `vite-plugin-startup-chunks.test.ts`: the new group, and the
  preload-helper fixture.
- `vite-plugin-lazy-chunks.test.ts`: `lazyLibraryChunks`.
- `app-version.test.ts`: the document read and its fallback;
  `vite-plugin-bundled-version.test.ts`: the tag, and refusing an
  unexpected version.
- `vite-plugin-startup-chunks.integration.test.ts` and
  `vite-plugin-renderer-preload.integration.test.ts` pass unchanged.
- Production build in headless Chromium: the shell mounts, and all 64
  dynamic-entry chunks import.
- The public-site browser suite passes with the hosted client's new tag.

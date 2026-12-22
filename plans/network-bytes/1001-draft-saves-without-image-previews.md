---
id: 1001
title: "Composer: stop uploading image previews with every draft save"
phase: 1
plan: "T-1"
status: done
depends_on: []
blocked_by: ""
owner: "build pipeline"
branch: "network-bytes-fixes-0ab6bb9ae73e-r1"
pr: "pending: the pull request this branch opens"
updated: 2026-12-12
---

# 1001 · Composer: stop uploading image previews with every draft save

- **Report:** [T. Transcripts and the composer](../../docs/reports/2026-12-11-network-bytes-review.md#t-transcripts-and-the-composer) (T-1)
- **Depends on:** none
- **Batch:** small client and package fixes, with [1003](1003-desktop-package-without-maps-and-declarations.md), [1004](1004-compress-ttf-static-files.md), [1010](1010-seed-annotation-asset-cache.md), [1011](1011-electron-languages.md), [1012](1012-narrower-small-reads.md), [2025](2025-hosted-landing-page-assets.md). See the [index](0000-index.md#batches).
- **Size:** S
- **Area:** `apps/web` composer draft persistence, backend draft storage. Read first: [native-agent-service.md](../../docs/architecture/native-agent-service.md).

## Goal

A draft with a pasted image saves in a few hundred bytes, as a draft without one does. Today each save uploads the image again as a base64 data URL, stores it and downloads it back.

## Finding covered

| ID | What | Where | Size | Evidence |
| --- | --- | --- | --- | --- |
| T-1 | A pasted image is attached with `previewUrl: dataUrl`. The persisted draft is the attachment list as it stands, a save runs 400 ms after any change, the request body is not compressed, and the backend returns the whole record. | `apps/web/src/hooks/useNativeComposeBarPaste.ts:330-336`; `apps/web/src/hooks/useNativeComposeDraftPersistence.ts:91-106`, `:325-358`; `apps/web/src/lib/native-draft-attachments.ts:35-42`; `apps/backend/src/core/storage/drafts.ts:299-325` | About 2 MB each way per typing pause for a 1.5 MB image (estimate) | checked |

Evidence labels are the report's: *checked* means the code path was re-read for the report, *reported* means it rests on one sub-review. Sizes are *measured*, *computed* or *estimate* as stated.

## Work

- [x] Re-open each cited site on the current tree and record drift in Notes.
- [x] Leave `data:` preview URLs out of the value the draft persistence sends (text, mentions, paths and names stay).
- [x] On hydration, rebuild an image attachment's preview from its `path` through the existing environment image source, and show the file name when the file has gone.
- [x] Answer `save_compose_draft` with the revision, the time and any migration references only. Keep the command's result schema compatible with a client that still reads `value`.
- [x] Check what another window does on the `compose-draft` announcement and make sure it does not read the value back when it holds the revision.
- [x] Decide what happens to stored drafts that already hold previews (see Decisions).

## Tests

- [x] A draft with a pasted image persists a value with no `data:` URL, and its encoded size does not grow with the image.
- [x] A hydrated draft shows the image preview from its path, and a draft whose file is gone still restores its text and attachment row.
- [x] The save answer carries no draft value; a revision conflict is still detected and reported.
- [x] Dispatching the prompt still sends the attachment path.

## Invariants to keep

- The draft's compare-and-set revision still fences concurrent writers.
- Older clients, older backends and older nodes keep working: a new field or answer form is negotiated or ignored when unknown. Follow [version-compatibility.md](../../docs/architecture/version-compatibility.md#domain-contracts) for any command or contract change.
- A draft survives a reload, a tab close and a backend restart exactly as before, apart from how its preview is obtained.

## Decisions

1. **Where is the preview removed?**
   - **In the client before it sends (recommended)**. Pros: the bytes never cross the network. Cons: an older client still uploads them.
   - In the backend on save. Pros: covers older clients' stored size. Cons: the upload has already happened, so the network cost stays.
2. **What does a save answer?**
   - **Revision, time and migration references (recommended)**. Pros: nothing is echoed. Cons: a result shape change to carry through the contract.
   - The whole record as today. Pros: no contract change. Cons: every save downloads what it just uploaded.
3. **Stored drafts that already hold previews.**
   - **Leave them; the next save drops the preview (recommended)**. Pros: no migration. Cons: an untouched old draft keeps its size until edited.
   - A one-time record upgrade. Pros: store shrinks at once. Cons: a migration for data that fixes itself.

## Done when

- [x] A draft save with an attached image is under 2 KB on the wire in both directions, shown by a test on encoded size.

## Validation

`mise run format:check`, `mise run lint`, `mise run typecheck`, and the owning tests through `mise run test:files`. Scenario suites this area adds: `mise run test:browser` (browser-visible renderer flow). Review preparation runs `mise run test` once against the committed branch. Follow [Choosing validation for a change](../../docs/development/testing-guide.md#choosing-validation-for-a-change).

## Needs live evidence or user approval

- A paste, a reload and a send in a real browser on a `dev:test` profile, to see the preview return from the file.

## Notes

- **2026-12-12, drift.** Re-read every cited site on `main` at `ba5c2c8e3`. The paste handler still attaches `previewUrl: dataUrl` (`useNativeComposeBarPaste.ts:330-336`); `readDraft` (now `useNativeComposeDraftPersistence.ts:91-106`) and `PersistedDraftAttachment` were unchanged; the save debounce is still 400 ms; `saveComposeDraft` (`storage/drafts.ts:299-325`) still returns the whole record. One more writer the report did not name, `nativeComposeDraftPersistValue` (`stores/nativeComposeStore.ts`), builds the same value for the first-send and provider-handoff saves; it strips previews too.
- **2026-12-12, the `compose-draft` announcement.** No renderer handler listens for `compose-draft` (only the backend announces it; `resource-sync` and the workflow handlers have no entry), so another window never reads the value back. Nothing to change.
- **2026-12-12, what was done.** `persistableDraftAttachments` (`lib/native-draft-attachments.ts`) drops `data:` and `blob:` previews (a `blob:` URL dies with its page, so it was never useful after a reload) from every persisted value. Hydration rebuilds a restored image's preview through the shared media resolver (`resolveMediaUrl`: a container read of the workspace-relative path, or a host read of the absolute path) and writes it into the store as display state, without scheduling a save. A file that has gone leaves the row as it was: the composer shows the file name (the native composer's existing non-preview row; the tmux composer now shows a file icon instead of a broken image) and dispatch still sends the path. `save_compose_draft` takes an optional `answer: "revision"`; with it the backend leaves `value` out of the answer. The web client always sends it. An older backend ignores it and echoes the record, which the client accepts; an older client does not send it and still gets `value`. The result schema (`SavedComposeDraftSchema`) makes `value` optional. No domain bump: a new optional field.
- **2026-12-12, decisions.** 1: in the client before it sends. 2: revision, time and migration references, opt-in through `answer` so the result stays compatible. 3: stored drafts that already hold previews are left alone; the next save drops the preview.
- **2026-12-12, sizes.** The test saves a draft with a 1 KB and a 1.5 MB pasted image: both encode to the same few hundred bytes (under 2 KB), and the backend answer with `answer: "revision"` is under 512 bytes for a 64 KB draft.
- **Not done here.** The real-browser paste, reload and send on a `dev:test` profile (*Needs live evidence*) was not run in this build stage.


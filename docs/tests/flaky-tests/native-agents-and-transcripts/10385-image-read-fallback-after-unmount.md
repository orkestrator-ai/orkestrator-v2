# A pending gallery read reached the next test's file reader

- **ID:** 10385
- **Status:** resolved
- **Date observed:** 2026-12-17
- **Base commit:** `1e0cc66b4` on the image thumbnail branch
- **Test:** `pinned transcript images > a Markdown image in a message is read through its pin and cached by it`
- **File:** `apps/web/src/components/chat/rich/MediaSnapshots.test.tsx`
- **Original command:** `mise run test:logged -- --name tiles-web5 -- bun --cwd=apps/web test ./src/components/chat/rich/MediaGallery.test.tsx ./src/components/chat/rich/MediaSnapshots.test.tsx ./src/lib/chat/image-preview-cache.test.ts ./src/lib/chat/rich-markdown/media-resolver.test.ts ./src/components/build-pipeline/pipeline-transcript.test.ts ./src/components/chat/NativeMessage.test.tsx ./src/components/bug-report/BugReportSheet.test.tsx ./src/startup-closure.test.ts --parallel=2 --only-failures`
- **Worker configuration:** two Bun workers, eight files
- **Failure:** `expect(calls("read_file_base64")).toEqual([])` received a read of `/tmp/gone.png` after 5.18 ms.
- **Suite counts:** 426 passed, one failed in 10.98 s.
- **Isolated rerun:** `mise run test:logged -- --name tiles-snapshots -- bun --cwd=apps/web test ./src/components/chat/rich/MediaSnapshots.test.tsx --parallel=2 --only-failures` passed in 1.0 s.

## Resolution (2026-12-17)

The preceding unavailable-image test waited for the pin request to start. The
gallery could still try a direct read after the mock reset. Delaying the
original request's rejection by 20 ms and the next test's setup by 40 ms
reproduced the unexpected call in isolation (21 passed, one failed in
1.03 s). Waiting for the gallery's unavailable message before teardown
passed with both delays in place. The delays were then removed.

The stress run also exposed a fixed detail reference shared by repeated
runs of the deferred thumbnail test. Each run now uses its own reference.
`mise run test:logged -- --name snapshot-stress2 -- bun --cwd=apps/web test ./src/components/chat/rich/MediaSnapshots.test.tsx --parallel=2 --only-failures --rerun-each=10`
passed in 2.7 s with the original no-read assertion intact.

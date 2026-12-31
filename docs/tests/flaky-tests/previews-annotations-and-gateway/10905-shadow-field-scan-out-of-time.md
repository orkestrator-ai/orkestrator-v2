# Shadow field scan ran out of its 100 ms

- **ID:** 10905
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `sensitive-field masks inside open shadow roots > responsive page script
  delivers scan rectangles and completeness for 33 fields`, `more visible fields than
  can be listed make the scan incomplete`
- **File:** `apps/desktop/tests/browser-preview-shadow-follow-ups.test.ts`
- **Failure:** 27 fields listed where 32 were expected; the scan reported itself
  incomplete.

## Resolution (2026-12-31)

Found while looking for the cause of
[10903](../backend-services-and-tooling/10903-desktop-token-rotation-inherits-worker-flag.md):
1 of 60 runs, with a load average of about 130 on 18 cores.

- **Root cause:** the same as [0780](0780-annotation-script-structural-html-custom-element.md).
  The page script stops a scan after 100 ms and says that it is incomplete, which is
  what it should do. The tests assert which fields a finished scan lists, and a
  worker that did not get the processor lost its 100 ms.
- **Fix:** the scans of this file run on the stopped clock that the page harness
  already has (`onStoppedClock`), with a form for calls that answer with a promise.
  The visit and field limits still apply. The app's 100 ms is unchanged.
- **Reproduced:** yes — with a clock that jumps 150 ms at each reading, the old file
  failed both tests with the recorded message and the new one passed 16 of 16.
- **Stress:** `bun scripts/test-under-contention.ts --core <n> --burners 4 -- bun scripts/test-files.ts --parallel=1 <file>`, with five loops, passed 16 of 16 for this file and 16 of 16 for
  `browser-preview-annotation-script.test.ts`, which shares the harness.

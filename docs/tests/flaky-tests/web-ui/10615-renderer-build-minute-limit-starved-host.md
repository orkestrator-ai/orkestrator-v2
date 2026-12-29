# Production build tests: one build outlasts its minute on a starved host

- **ID:** 10615
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Base:** `d8e28d1761f48191437df426ad3f744fe0dd1fb3`.
- **Observed head:** `9293ee71d` on `fault-tolerant-file-cedcc5c8be21-r1`.
- **Files:** `apps/web/src/lib/vite-plugin-startup-chunks.integration.test.ts`,
  `apps/web/src/lib/vite-plugin-renderer-preload.integration.test.ts`
- **Tests:** `the production build ships the startup closure as a few groups and keeps every on-demand chunk`
  and `the built startup document preloads the renderer's static closure after its CSP`
- **Failure:** the build ended with 143 instead of 0, after 61.4 s and 63.1 s:
  the test's own 60 s limit stopped it with SIGTERM. Neither build reported an
  error.
- **Original command:** `mise run test:files --` with 12 files (five backend, one
  protocol and six web files, the web files with `--parallel=4`), run by a build
  pipeline's test step on Linux x64 with 16 CPUs. The host's 15-minute load
  average was still 69 a quarter of an hour later. The group got 79 s of CPU
  time in 116 s of wall time; an hour before it got 142 s in 38 s and these
  tests passed.
- **Suite counts:** 288 passed and 4 failed of 292. The others are
  10535 and 10611.
- **Isolated rerun:** not run; the stage that made the fix may not run tests.

## Resolution (2026-12-29)

- **Root cause:** the two files each ran a full production build of the renderer
  at the same time, on a host with no CPU time to spare. One build takes about
  22 s of CPU time: timed twice by hand on the observed head, it took 9.1 s and
  5.7 s at a load average of about 25, and succeeded. So the branch did not make
  it slow or keep it from ending.
- **Fix:** a build of the renderer may take 180 s in both files, the time
  `renderer-build-output.integration.test.ts` gives its build, and the tests'
  own limits leave room for it. A build that fails still fails the test at once.
  The small fixture builds keep their minute.
- **Reproduced:** no — the fixing stage may not run tests. A raised limit without
  a reproduction is weaker evidence.
- **Stress:** not run.

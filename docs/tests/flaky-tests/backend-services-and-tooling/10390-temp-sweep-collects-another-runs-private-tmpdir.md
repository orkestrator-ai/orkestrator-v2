# The runner's temp sweep test also collected another run's stale private tmpdir

- **ID:** 10390
- **Status:** resolved
- **Date observed:** 2026-12-19
- **Base commit:** `e451e8e1ec27002aface14cf3c803503f65e5521` (merge base of the observing branch `saved-transcript-preview-2c5ed3a8fc7c-r1`)
- **Test:** `the runner's one sweep covers all three preload sweeps`
- **File:** `tests/unit/test-temp-sweeps.test.ts:50`
- **Original command:** `mise run test:logged -- --name review-default-tests -- mise run test` (macOS, Multi Review address-findings rerun)
- **Worker configuration:** root node-only tests in the concurrent default aggregate, beside the workspace, root, bridge and protocol groups.
- **Failure:** `expect(received).toEqual(expected)`: the sweep returned the three fixture directories plus `/private/tmp/ork-test-tmp-2802-VbpwEM`, a private tmpdir of a process that no longer existed. Duration 77.63 ms.
- **Suite counts:** root node-only tests 2,717 passed, 1 failed, 49 skipped; every other group passed. Test groups finished in 527.3 s.
- **Evidence:** `/var/folders/hc/8ntcxqnj4916wj9cxy6vx16c0000gn/T/orkestrator-test-run.gugoiv/root-node-only-tests.log.gz`.
- **Isolated rerun:** the aggregate runner reran `tests/unit/test-temp-sweeps.test.ts` alone once: passed (98 ms).
- **Scope:** the observing branch changes neither `tests/test-temp-sweeps.ts`, `tests/private-tmpdir.ts` nor this test. No test or timeout was loosened.
- **Hypothesis:** an isolation gap in the test, not a load race. The test points `TMPDIR` at a private root, but `privateTmpdirRoot(root)` resolved to the shared system `/private/tmp` (the fixture's `Stale3` directory was created there too). The sweep therefore also collects any real `ork-test-tmp-<dead pid>-*` directory older than its age limit that another run left behind, and the exact-equality assertion fails. The failing run's sweep deleted that directory, which is why the rerun alone passed. A fix would make the private tmpdir root follow the fixture root, or assert that the result contains the fixture directories rather than equals them, only if the sweep's reach into the shared root is intended.

## Resolution (2026-12-22)

- **Root cause:** the isolation gap in the hypothesis. The sweep always read
  the shared private-tmpdir root, so the result depended on what other runs had
  left there, and the test could delete it.
- **Fix:** `sweepTestTempDirs` in `tests/test-temp-sweeps.ts` takes the
  private-tmpdir root, with the shared one as its default. The test passes its
  fixture root. The exact comparison is unchanged.
- **Reproduced:** yes — with a leftover `ork-test-tmp-<dead pid>-*` directory
  in a simulated shared root, the test failed with that extra entry before the
  fix. After it the test passed and left the directory alone.
- **Stress:** `bun test --preload ./tests/setup-node.ts --isolate --parallel=1 --only-failures ./tests/unit/test-temp-sweeps.test.ts --rerun-each=20`
  passed 40 of 40, beside seven other owners' stress runs.

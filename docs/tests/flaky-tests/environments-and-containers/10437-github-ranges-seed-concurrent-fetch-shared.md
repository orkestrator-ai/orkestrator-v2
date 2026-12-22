# GitHub ranges seed: concurrent requests start a second fetch under load

- **ID:** 10437
- **Status:** resolved
- **Test:** `GitHub ranges seed > concurrent requests share one fetch, and a failed fetch is not repeated for a while`
- **File:** `apps/backend/tests/github-ranges-cache.test.ts:206`

## Observation (2026-12-21)

Linux x64, 16 cores, load average about 12, Bun 1.5.0. Branch
`portable-worker-tools-57457ad69109-r1` at `9a3e873e1`, base
`ce24f806a0575ccbcde26b773fb7503fb40370da`. The branch changes only the
portable worker image, its docs and `tests/unit/version-drift.test.ts`;
nothing the owning file imports.

`mise run test:logged -- --name review-default-tests -- mise run test`
(default tier, workspace group). The backend package reported 22014 pass and
1 fail across 22153 tests in 1575 files (222.6 s). The test failed in 1.24 ms
at line 206: `expect(calls).toBe(1)` received `2`. Every other group passed.

The aggregate's own isolated rerun of the owning file passed: 18 pass,
0 fail, 126 `expect()` calls, 644 ms.

## Hypothesis

Likely a product race rather than a slow test. `githubRangesSeed`
(`apps/backend/src/core/git/github-ranges-cache.ts`) checks `inFlight`
synchronously, then awaits `ensureGithubRangesSeedDirectory` and `seedAge`
before `refreshOnce` registers the refresh. All three concurrent callers pass
the first check with nothing in flight and read the seed as missing. The test
releases the fetch gate immediately, so when one caller's awaits are delayed
under load, the first refresh can finish (writing the seed and removing its
`inFlight` entry) before that caller reaches `refreshOnce`, which then starts
a second fetch from its stale age. In production this spends a second request
of GitHub's anonymous per-address allowance when several creates or starts
land together on a slow host.

A likely fix is to re-read the seed's age inside the deduplicated refresh and
return the file without fetching when it is already fresh. Not reproduced
yet: an injected delay in one caller's `seedAge` before `refreshOnce` should
make it fail deterministically.

## Resolution (2026-12-22)

- **Root cause:** a product race, as the hypothesis says. `githubRangesSeed`
  read the seed's age before joining the shared refresh. A caller held between
  the two arrived after the first refresh had written the seed and left
  `inFlight`, so it fetched again from its stale age.
- **Fix:** `refreshOnce` in
  `apps/backend/src/core/git/github-ranges-cache.ts` reads the age again inside
  the shared refresh and returns the file without a request when it is already
  fresh. `a request that read the seed before another one refreshed it does not
  fetch again` covers it. `a seed under a day old is served without waiting and
  refreshed behind it` now waits for its background fetch to start, which
  happens slightly later than before.
- **Reproduced:** yes — with one caller's age read held 40 ms, the unchanged
  test failed as recorded (expected 1, received 2) and passed after the fix
  under the same delay. The new test failed on the old code.
- **Stress:** from the repository root,
  `bun test --cwd apps/backend --preload ../../tests/setup-node.ts --isolate --parallel=1 --only-failures ./tests/github-ranges-cache.test.ts --rerun-each=20`
  passed 380 of 380, beside seven other owners' stress runs.

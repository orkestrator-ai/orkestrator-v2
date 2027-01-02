# Portable worker padded request check: the helper reads half a request

- **ID:** 10528
- **Status:** resolved
- **Test:** `ork-worker works against a fake engine under dash: helper`
- **File:** `tests/unit/portable-worker.integration.test.ts`
  (`tests/unit/portable-worker/helper-checks.sh`). Since 2026-12-28 the check is
  the part `helper-requests`, in
  `tests/unit/portable-worker-helper-dash.integration.test.ts`
  (`tests/unit/portable-worker/helper-request-checks.sh`)

## Observation (2026-12-22)

GitHub Actions run 51015838571 on #2984, job `Tests (root-bridges)`, commit
`da8a4527d`, merge base `a57ae4af7`. The case failed after 22,579 ms with
`FAILED: a padded request was served`. The group's counts were 159 pass and
1 fail across 6 files in 360.14 s. The same file was reported to pass when
rerun alone. The branch does not touch the test, its scripts or the helper.

## Resolution (2026-12-22)

- **Root cause:** a race in the check, not in the product. It wrote the padded
  request straight into `runtime/helper/request` from three commands. Until the
  second one wrote, the file held only `update=pad restart=yes`, a valid
  request. The helper polls that file, and when it read it then, it rightly
  served it. The backend stages its request and renames it into place
  (`ask` in `apps/backend/src/portable-worker/helper.ts`), so it has no such
  moment.
- **Fix:** `put_request` in `tests/unit/portable-worker/update-helpers.sh`
  writes a request to a file that the helper does not read and moves it into
  place. The padded request, the malformed ones and `ask` all use it. The
  helper also keeps reading the fixture's `clock`, which was truncated and
  rewritten in place, so `set_clock` now replaces that in one step too. What
  the checks demand did not change.
- **Reproduced:** yes, on Linux x64 (16 cores) in a copy of the scripts with a
  delay after the first `echo`. Before the fix, dash failed with the recorded
  message at 0.05 s and at 0.1 s. At 0.3 s dash and bash both failed one line
  earlier, with `unexpected stop  in calls`, because the update had gone
  further. bash passed once at 0.05 s. After the fix, both shells passed with
  the 0.3 s delay. With the size check taken out of a copy of `worker-helper`,
  the fixed check still fails, so it still requires a refusal.
- **Stress:** the `helper` part passed 10 of 10 times under dash and 10 of 10
  under bash, five at a time on a busy host. Each run was
  `dash tests/unit/portable-worker/check.sh helper dash` or
  `bash --posix tests/unit/portable-worker/check.sh helper bash`.

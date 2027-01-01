# The packaged tamper test copies the app into a full `/tmp`

- **ID:** 10967
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `shipping binary rejects app-folder tampering`
- **File:** `e2e/agent-testing/packaged-security-electron.spec.ts`
- **Command:** `mise run test:package:security` in the Test step of a review of
  `16bcbeefa` on a 16-core x64 Linux machine. The other tests of the file that run on Linux passed.
- **Failure:** `Unknown system error -122, copyfile` from the `cp` of the package,
  before the app was started.

## Resolution (2026-12-31)

- **Root cause:** error 122 is `EDQUOT`. The test copies the whole package, 736 MB,
  into the temporary directory. `/tmp` on this host is a tmpfs with a limit per user
  of 24.9 GiB (see 10818). Other work held 24.7 GiB of it when measured about 80
  minutes after the failure; the use at the time of the failure is not known.
- **Fix:** the test makes its directory with `createLargeTempDir`
  (`tests/large-temp-dir.ts`), so on Linux the copy goes to `/var/tmp`, on disk. The
  helper is the one 10818 introduced, moved to where both suites can import it. The
  assertions are unchanged.
- **Not from the branch it was seen on**, which does not change this test's copy.
- **Reproduced:** no, not on purpose: filling the limit would break other work on the
  host. The error code and the measured use are the evidence.
- **Stress:** none run.

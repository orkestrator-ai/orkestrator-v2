# The install limit ended before the slow setup command started under load

- **ID:** 10978
- **Status:** open
- **Observed:** 2026-12-31, `mise run test:files -- --parallel=2` over seven review
  worker files, with two more such runs beside it, on an 18-core Linux host at a
  load average of 135 to 200. Base: `90d720ae8`.
- **Test:** `/bin/zsh names the setup command that took too long, whatever the commands print`
- **File:** `apps/backend/src/core/review/validation-worker.install-limit.test.ts`
- **Failure:** the report said "the project's setup did not finish within 5 seconds",
  not "setup command 3 of 4 did not finish within 5 seconds." (8.3 s).
- **Isolated rerun:** the unchanged file passed alone with one worker in 22.3 s.

Hypothesis, not confirmed: the five-second limit is real time, and the file's own
comment says a busy host could use it up before the slow command starts. No
assertion, deadline or skip was changed.

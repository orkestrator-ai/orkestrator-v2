# The IPv6-only preview shows another process's page (`e2e/preview/private-origin.spec.ts`)

- **ID:** 11048
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `[webkit] an IPv6-only service loads through its private origin`
- **File:** `e2e/preview/private-origin.spec.ts`
- **Command:** the preview browser suite (three engines, one worker) in a pipeline's
  Test step, beside the isolated agent browser suites on a busy 16-core x64 Linux
  machine. Branch commit `354ab2ef5`, base `45a9b88dc`. Chromium and Firefox passed
  in the same run.
- **Failure:** after sign-in the page had no `data-loaded="browser-ipv6"`.
- **Evidence:** `GET /` was answered with status 401 and the gateway login page of
  another test profile, which one of the suites beside it had started.
- **Not the cause of [2880](2880-chromium-preview-ipv6-app-script-not-run.md):** that
  one has the same symptom, but its probe missed the IPv6 listener. Here the IPv4
  address really had a listener.

## Resolution (2026-12-31)

- **Root cause:** a fault in the harness. The fixture listened on port 0 of `::1`,
  and the service is registered with the address family `auto`, which asks
  `127.0.0.1` first. The system gives out ephemeral ports for each address on its
  own, so another process can get the same number on `127.0.0.1`. The preview then
  rightly showed that process.
- **Fix:** `apps/backend/src/preview-ipv6-fixture-test-support.ts` takes a port from 20000 to
  29999, below the ephemeral ranges of Linux and macOS, after checking that
  `127.0.0.1` has nothing there. If every try is taken, the harness fails instead of
  reporting that the host has no IPv6.
- **Reproduced:** no. The cause is read from the page that the failing run saved.
- **Stress:** not run.

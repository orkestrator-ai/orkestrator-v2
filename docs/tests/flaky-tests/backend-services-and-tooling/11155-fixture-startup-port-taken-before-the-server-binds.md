# A fixture server test finds its free port taken

- **ID:** 11155
- **Status:** open
- **Observed:** 2027-01-01, once on a Linux host, in `mise run test:slow`, whose root
  files run with `--parallel=1`. 502 tests of that part passed and this one failed.
- **Base:** `30259eb0c`
- **Test:** `component fixture startup > build and preview share the owned output directory with a literal dollar sign`
- **File:** `tests/unit/playwright-fixture-server-startup.integration.test.ts`
- **Failure:** Playwright exited 1 after 1.5 s: `http://127.0.0.1:44341 is already
  used, make sure that nothing is running on the port/url`.
- **Rerun:** the whole file passed when it ran on its own, on the same commit (38 s).

## Assessment

The test takes its port from `freeLoopbackPort` (`scripts/loopback-network.ts`),
which binds port 0, closes the socket and returns the number. Nothing holds the
port until Playwright checks it. The number comes from the range that Linux also
gives to every other socket on the host (32768 to 60999), so another process can
take it in between. What took 44341 is not known.

`freeLoopbackPorts` in `e2e/agent-testing/published-backend-support.ts` avoids this
by choosing ports below that range. Doing the same here is the likely fix. It was
not made: the branch that saw the failure changes two browser specs and nothing
that this test uses.

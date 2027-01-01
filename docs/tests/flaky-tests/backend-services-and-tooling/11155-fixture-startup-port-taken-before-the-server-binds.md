# A fixture server test finds its free port taken

- **ID:** 11155
- **Status:** resolved
- **Observed:** 2027-01-01, once on a Linux host, in `mise run test:slow`, whose root
  files run with `--parallel=1`. 502 tests of that part passed and this one failed.
- **Base:** `30259eb0c`
- **Test:** `component fixture startup > build and preview share the owned output directory with a literal dollar sign`
- **File:** `tests/unit/playwright-fixture-server-startup.integration.test.ts`
- **Failure:** Playwright exited 1 after 1.5 s: `http://127.0.0.1:44341 is already
  used, make sure that nothing is running on the port/url`.
- **Rerun:** the whole file passed when it ran on its own, on the same commit (38 s).

## Assessment

The test took its port from `freeLoopbackPort`, then in
`scripts/loopback-network.ts`, which bound port 0, closed the socket and returned
the number. Nothing held the port until Playwright checked it. The number came
from the range that Linux also gives to every other program on the host (32768 to
60999), so another process could take it in between. What took 44341 is not known.
Playwright prints this message only when the address answers an HTTP request, so
it was an HTTP server.

## Resolution (2027-01-01)

- **Root cause:** the gap above. A program that asks the system for any free port
  can be given the one the test has just let go.
- **Fix:** `freeLoopbackPort` and `freeLoopbackPorts` are now one helper in
  `packages/protocol/src/testing/ports.ts`, used by this test, by
  `scripts/loopback-network.ts` and by the two-backend browser specs. It picks from
  32000 to 32767: below the default ranges of Linux (from 32768) and macOS (from
  49152), so the system gives these ports to no other program, and above 20000 to
  31999, which Orkestrator reserves for environments. It also holds the UDP port of
  the same number until the test releases it or the process ends, so two runs that
  start together never get the same port. Playwright needs the number before its
  server starts, so the server cannot pick the port and report it.
- **Reproduced:** yes.
  - After 200 picks, another process opened 3,000 servers on ports the system chose.
    With the old helper it was given 80, 81 and 86 of the 200 ports in three tries;
    with the new one, none in three tries.
  - In a private network namespace where another process kept opening and closing
    HTTP servers on port 0, this test failed 5 of 5 times with the old helper: twice
    with the recorded message and three times with `Port <n> is already in use`.
  - `a port taken before the run starts is named in the error` takes the port on
    purpose and checks the recorded message.
- **Stress:** in the same namespace with the same servers opening and closing, four
  copies at once of
  `bun test tests/unit/playwright-fixture-server-startup.integration.test.ts --rerun-each=3`,
  limited to five of its seven tests, passed 60 of 60. The other two passed 6 of 6 in
  one copy afterwards. They could not run twice at once in one checkout then: Vite
  refused a second build or preview of the same project. That was not about ports, and
  separate checkouts were not affected. Since then each run gives Vite a cache
  directory of its own (`ORKESTRATOR_VITE_CACHE_DIR`), where Vite keeps that lock, so
  whole copies of the file can run at once. Those two tests now start two builds and two
  previews side by side to check it.
- **Not tested:** macOS itself, and a host whose administrator has widened the system's port
  range to start below 32768. There the system can hand out these ports too. macOS
  lets a port be bound beside a listener on every address; `ports.test.ts` acts that
  out with a bind check that always passes.

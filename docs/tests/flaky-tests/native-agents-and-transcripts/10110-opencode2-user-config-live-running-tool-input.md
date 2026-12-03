# OpenCode user-config live test read a running shell call as its output

- **ID:** 10110
- **Status:** resolved
- **Date observed:** 2026-12-03 (twice: once in a full live-set run, once in
  the first of five isolated reruns)
- **Base:** `ea0ba34b2`
- **Test:** `a 2.x server sees the user's global MCP servers and commands,
  never their plugins`
  (`apps/backend/src/core/opencode2/opencode2-user-config.live.test.ts`).
- **Failure:** `expect(received).toContain("PW= END")` at line 177. The
  received value was the shell call while it still ran:
  `{"type":"tool",…,"state":{"status":"running","input":{"command":"echo PW=${OPENCODE_PASSWORD:+SET} END",…},"metadata":{}}}`,
  after 1,100 ms.
- **Original command:** `RUN_LIVE_OPENCODE2=1 OPENCODE2_CLI_PATH=<2.4.4 binary>
  bun test --cwd apps/backend src/core/opencode2/opencode2- --parallel=1`
  (the OpenCode 2.x live set, one worker, a reserved-port guard preload):
  55 pass, 1 fail in 21 files.
- **Isolated reruns:** the same file alone, five times: 1 pass and 1 fail
  in the first run (the same failure), then 2 pass and 0 fail four times.

## Resolution (2026-12-03)

- **Root cause:** a race in the test's `toolOutput` helper, not in the
  product. It serialized every tool part and returned once the text held
  `END`. The command it waits for (`echo PW=${OPENCODE_PASSWORD:+SET} END`)
  holds `END` itself, so a read that caught the call still `running` matched
  on its input before any output existed. A faster scripted turn on OpenCode
  2.4.4 made that window easier to hit. The password check was never wrong;
  the output was simply not read.
- **Fix:** `toolOutput` reads only settled calls (`completed` or `error`)
  and only their output (`state.content`).
- **Reproduced:** the captured failure shows the matched part `running`
  with `END` only in its input, which the old helper accepted and the new
  one cannot.
- **Verification:** the file alone, ten fresh runs against the 2.4.4
  binary: 2 pass, 0 fail each time.

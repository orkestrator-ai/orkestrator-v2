# Pi signed approval: the test read the port file before the port was in it

- **ID:** 10650
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Test:** `launcher snapshot reaches Pi and only a signed answer releases a
  pending tool`
  (`bridges/pi-bridge/src/testing/signed-approval.integration.test.ts:94`)
- **Observed in:** CI run 52563924995, job 162638084013 `Tests (root-bridges)`,
  at `b92033dd2`, and in local runs.
- **Failure:** `TypeError: ECONNREFUSED: Unable to connect` with
  `path: "http://127.0.0.1/session/create"`: the address has no port.
- **Isolated rerun:** passed.

## Resolution (2026-12-30)

- **Root cause:** a fault in the test. The fixture process wrote its port with
  `writeFileSync`, which creates the file empty and then writes to it. The test
  polls for the file's existence. When the fixture was descheduled between the
  two steps, the test read an empty string, built `http://127.0.0.1:` and was
  refused on port 80. The bridge was listening the whole time.
- **Fix:** the fixture writes `address.partial` and renames it to `address`, so
  the path never exists without the port in it. No deadline, retry or assertion
  changed.
- **Reproduced:** yes. A temporary 200 ms sleep in the fixture between opening
  the file and writing to it failed the test 3 of 3 times with the CI error and
  the same port-less URL. With the fix, the same sleep between opening and
  writing the partial file passed 5 of 5.
- **Stress:** the loop of [10633](10633-codex-stop-misses-an-early-turn-end.md)
  over this file from `bridges/pi-bridge` (`--name s-pi`, `--core 15`): 12 of
  12, 30.1 s, base `575588b6d`.

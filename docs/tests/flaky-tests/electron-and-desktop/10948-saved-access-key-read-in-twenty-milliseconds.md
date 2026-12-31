# The saved access key test gave a readable key 20 ms

- **ID:** 10948
- **Status:** resolved
- **Observed:** 2026-12-31, nightly full run on macOS, one-minute load average 21
  to 194 on 18 cores. Failed once, passed alone.
- **Base:** `e8955630f`
- **Test:** `a saved key that cannot be read now is replaced for this run, never on disk`
- **File:** `apps/desktop/tests/remote-access-key.test.ts`
- **Failure:** the last start, with a store that works again, returned a new key
  instead of the saved one.

## Resolution (2026-12-31)

- **Root cause:** the test. It needs a short wait for the store that never answers,
  but gave the same 20 ms to every start. The start that must find the saved key
  also had to read and decrypt it in 20 ms. On a busy machine the wait ended
  first, and the app then rightly went on with a key for that run only.
- **The app loses no key.** A key file that exists is never written again, whether
  it cannot be decrypted, cannot be read or takes too long: `saved()` in
  `apps/desktop/electron/remote-access-key.ts` writes only after the file was found
  missing. The app waits 10 s, not 20 ms. The app was not changed.
- **Fix:** only the store that never answers gets 20 ms. The other starts use the
  app's own wait. The locked store and the damaged file are now certain to fail
  for their own reason and not through the wait.
- **Reproduced:** yes, both ways. With 40 busy loops on its core and the test at
  `nice 10`, the unchanged test failed 3 of 5 times with the recorded difference.
  A decryption that took 40 ms failed it every time.
- **Fault put back:** with an app that saves a new key over one it cannot decrypt,
  the test failed.
- **Stress:** after the fix the file passed 30 of 30 under the condition that had
  failed 3 of 5:
  `bun scripts/test-under-contention.ts --core 7 --burners 40 -- nice -n 10 bun test --cwd apps/desktop ./tests/remote-access-key.test.ts --rerun-each=30`
- **Not tested:** a real credential store, on purpose, and macOS.

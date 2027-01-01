# Terminal: the seed's history warning is not on the page yet (`PersistentTerminal.test.tsx`)

- **ID:** 11111
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `PersistentTerminal > hands seed output and its cursor to attachment and retains the history warning across a delta`
- **File:** `apps/web/src/components/terminal/PersistentTerminal.test.tsx`
- **Command:** the default suite in a pipeline's Test step, beside other suites on a
  busy 16-core x64 Linux machine. Branch commit `354ab2ef5`, base `45a9b88dc`. The
  branch changes nothing in `components/terminal`.
- **Failure:** after 190 ms, `getByText` did not find "Some archived terminal output
  is unavailable. Current output is synchronized."
- **Isolated rerun:** the file passed alone (5.9 s).

## Resolution (2026-12-31)

- **Root cause:** a race in the test. The seed sets the warning and then writes to the
  terminal, and the test waits for that write outside `act`. So React schedules the
  render itself, and the `act` that follows does not wait for it. On a busy host the
  test looked for the text first.
- **The app is not at fault:** the warning is set before the write and nothing
  removes it until the next full replay.
- **Fix:** the test waits for the text. What it asserts is the same.
- **Reproduced:** no. The cause is read from the code.
- **Stress:** not run.

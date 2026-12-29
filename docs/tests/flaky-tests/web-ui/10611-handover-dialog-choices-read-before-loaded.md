# Command node handover: the machine choices are read before they have loaded

- **ID:** 10611
- **Status:** resolved
- **Date observed:** 2026-12-29
- **Base:** `d8e28d1761f48191437df426ad3f744fe0dd1fb3`.
- **Observed head:** `9293ee71d` on `fault-tolerant-file-cedcc5c8be21-r1`. The
  branch adds an entry to the menu this test opens, and does not change the
  handover dialog.
- **File:** `apps/web/src/components/federation/federation-ui.test.tsx`
- **Test:** `The title bar's command-node switcher > choosing another machine makes it the command node through the handover`
- **Failure:** `Unable to find an accessible element with the role "checkbox" and name "Machine A"`,
  after 624 ms. The open dialog still showed "Checking which machines it controls…".
- **Original command:** `mise run test:files --` with 12 files (five backend, one
  protocol and six web files, the web files with `--parallel=4`), run by a build
  pipeline's test step on Linux x64 with 16 CPUs. The host's 15-minute load
  average was still 69 a quarter of an hour later. The group got 79 s of CPU
  time in 116 s of wall time; an hour before it got 142 s in 38 s and these
  tests passed.
- **Suite counts:** 288 passed and 4 failed of 292. The others are
  10535 and 10615 (two tests).
- **Isolated rerun:** not run; the stage that made the fix may not run tests.

## Resolution (2026-12-29)

- **Root cause:** the dialog opens at once and then asks which machines the
  chosen one controls. The test waited for the dialog and read the choices
  without waiting for that answer. The dialog is not at fault: it shows that it
  is checking until it knows.
- **Fix:** the test waits for the checkbox, as the dialog's own test
  (`LazyCommandHandoverDialog.test.tsx`) does.
- **Reproduced:** no — the DOM in the recorded failure shows the checking step,
  and the fixing stage may not run tests.
- **Stress:** not run.

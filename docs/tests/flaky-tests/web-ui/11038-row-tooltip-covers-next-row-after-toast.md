# A row's tooltip covers the next row after a toast is dismissed (`e2e/SidebarActivityProbe.spec.ts`)

- **ID:** 11038
- **Status:** resolved
- **Date observed:** 2026-12-31
- **Test:** `Copy environment ID writes the selected row's ID to the browser clipboard and shows a toast`
- **File:** `e2e/SidebarActivityProbe.spec.ts` (`desktop-chromium`)
- **Command:** the component browser suite in a pipeline's Test step (2746 passed,
  199 skipped, 1 failed, 47.2 min), beside other suites on a busy 16-core x64 Linux
  machine. Branch commit `02a3d58c5`, base `45a9b88dc`. The same suite passed at
  `d46748557`.
- **Failure:** `locator.click: Test timeout of 120000ms exceeded`, on the first
  attempt and on the retry. The right click on `probe-neighbour` was refused about 200
  times because the tooltip of `probe-environment`, the row above, was over it.
- **Evidence:** the trace has the pointer on the dismissed toast, 700 px from the
  rows, and the page snapshot has the first row focused with its tooltip open. The
  test waited 0.9 s for the toast to go.

## Resolution (2026-12-31)

- **Root cause:** a product fault that a slow host exposes. Clicking the toast moves
  focus into it, and Sonner gives focus back to the environment row when the toast
  goes. The row opened its tooltip for any focus, 500 ms later. A fast test had
  already clicked the next row by then. A slow one found the tooltip over it, and
  Playwright does not move the pointer until its target is clear, so nothing closed
  it. A person saw the same tooltip appear with the pointer elsewhere.
- **Fix:** the row opens its tooltip for focus only when the row is
  `:focus-visible`, so for the keyboard (`EnvironmentRow.tsx`). Hover is unchanged.
- **Reproduced:** no, the spec was not rerun. A static page in the same Chromium
  confirmed the condition the fix relies on: a row focused by mouse, left for a
  clicked toast and focused again by script is not `:focus-visible`. A case in
  `EnvironmentItem.test.tsx` covers both kinds of focus.
- **Stress:** not run.
- **Follow-up:** `e2e/MergeReadyShimmer.spec.ts` (`remote waiting follows live
  activity, transport, container and deletion changes`) failed at `354ab2ef5` in both
  viewports, on both attempts, because it opened the tooltip with a script's focus
  after a mouse click. It now presses a key first, so the focus is the keyboard's.

# Sidebar remote row was no longer armed when the shortcut arrived

- **ID:** 10830
- **Status:** resolved
- **Date observed:** 2026-12-22
- **Test:** `remote row arming expires and child-frame focus revokes it`
- **File:** `e2e/SidebarCrossMachineSelect.spec.ts`
- **Failure:** no delete confirmation within 30 s of the shortcut.
- **First recorded in:**
  [6460](../aggregate-validation-runs/6460-component-browser-specs-under-host-load.md)

## Resolution (2026-12-31)

- **Root cause:** a clicked row stays armed for 1.5 s. The test clicked, moved
  focus and pressed the shortcut in real time. On a busy machine that took
  longer, so the app was right not to ask.
- **Fix:** the page's clock is stopped before the first click. Only the test
  moves it, and it still moves it past the window to check that arming expires.
- **Reproduced:** yes — with 1.7 s between the click and the shortcut, the old
  test failed and the new one passed. It also failed 1 of 8 runs with ten
  workers on seven cores.
- **Stress:** 12 of 12 with four workers on seven busy cores. An earlier form
  stopped the clock one second ahead and failed once, because the page needed
  longer than that to get there; it is now one minute.

# Sidebar zoom test read the pinned width after its release

- **ID:** 10908
- **Status:** resolved
- **Date observed:** 2026-11-15
- **Test:** `root CSS zoom 0.8 keeps pins in layout pixels`, `root CSS zoom 1.25 keeps
  pins in layout pixels`
- **File:** `e2e/SidebarMotion.spec.ts`
- **Failure:** the pinned width was `NaN`.
- **First recorded in:**
  [6460](../aggregate-validation-runs/6460-component-browser-specs-under-host-load.md),
  [9953](../aggregate-validation-runs/9953-launch-override-marker-browser-owners.md)

## Resolution (2026-12-31)

- **Root cause:** the pin exists only while the panel moves. The test clicked and
  then read the width in a second call. On a busy machine the motion had ended
  in between, and an absent width reads as `NaN`.
- **Fix:** an observer in the page, installed before the click, records every
  pinned width. The assertions on it are the same.
- **Reproduced:** yes — with 400 ms between the click and the read, the old test
  read `NaN` and the new one passed. It also failed 4 of 8 desktop runs with ten
  workers on seven cores.
- **Stress:** the fixed test and the case in
  [10830](10830-sidebar-remote-row-disarmed-before-shortcut.md) passed 30 of 30
  together, and 8 of 8 at the load above.

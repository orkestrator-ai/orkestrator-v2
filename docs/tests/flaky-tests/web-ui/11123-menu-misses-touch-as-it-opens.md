# A menu stays open when the touch outside it lands as it opens

- **ID:** 11123
- **Status:** resolved
- **Date observed:** 2027-01-01
- **Test:** `a finger that lifts after a dropdown menu has closed leaves focus on its trigger`
- **File:** `e2e/FocusVisibility.spec.ts` (`mobile-chromium`)
- **Failure:** `expect(locator).toBeHidden() failed`, `Expected: hidden`,
  `Received: visible`: the menu was still open 30 seconds after the touch
  outside it.
- **Command:** the nightly run of 2027-01-01, on base commit `f355c8ef4`. The
  test passed when run alone. Its worker count and log were not available to
  the person who wrote this record.

This was a fault in the product that a person can meet, not a slow test. The
30 second wait was never the problem: the touch had already been lost.

## Resolution (2027-01-01)

- **Root cause:** the Radix layer under every menu, select list and dialog
  (`@radix-ui/react-dismissable-layer` 1.2.5) added its `pointerdown` listener
  to the document in a `setTimeout(0)` after the layer was on the page. It waits
  so that the press that opens a menu does not also close it. A browser handles
  a waiting touch before a waiting timer, so a touch in that gap reached nobody
  and the menu stayed open until the next one.
- **Fix:** `patches/@radix-ui%2Freact-dismissable-layer@1.2.5.patch` adds the
  listener at once and skips only the event that was being handled while the
  layer was set up. `apps/web/package.json` names the exact version, so the
  `patched-dependencies` guard can check the installed copy against the patch.
  The guard also fails when `bun.lock` resolves any other version of the
  package, which is how a Radix upgrade would leave the patch behind: the menu,
  select list, dialog and tooltip packages each choose their own version, and
  the one `apps/web` names would stay where it is.
- **Tests:** “a touch outside a dropdown menu closes it even right after the
  menu appears” (same file) holds the page's timers, so the touch always lands
  in the gap. The touch cases in `dropdown-menu.test.tsx` no longer wait before
  they touch. The original test is unchanged.
- **Reproduced:** yes, in three ways, all on Linux with Chromium:

  | Condition | Before the fix | After |
  | --- | --- | --- |
  | The original test, with every page timer at least 100 ms late | 13 of 20 failed with the recorded error | 20 of 20 passed |
  | The same, 50 ms late | 1 of 20 failed | 20 of 20 passed |
  | The new test, which holds the timers | 16 of 16 failed with the recorded error | 20 of 20 passed |

  The original test without such a delay did not fail before the fix, in 40 runs
  on an idle host, 450 on four cores each with 5 to 12 workers and 30 on one
  starved core. The nightly failure is a rare hit on a gap of a few milliseconds.
- **Stress:** with the fix, both touch tests passed 150 of 150 with 12 workers
  on four cores, and 24 of 24 on one core beside four busy loops
  (`scripts/test-under-contention.ts --burners 4`).

## Can a person hit the gap?

Yes. A temporary probe recorded when the touch arrived and when the listener was
added, over 270 runs before the fix. The menu stayed open in all 139 runs in
which the touch came first, and closed in all 131 in which the listener did. The
probe's own work widened the gap, so its counts show what can happen, not how
often it does.

| Touch outside the menu | Page speed | Stayed open before | After |
| --- | --- | --- | --- |
| As soon as the menu is visible | full | 8 of 30 | 0 of 30 |
| As soon as the menu is visible | 20 times slower | 0 of 30 | not run |
| Together with the first tap | full | 29 of 30 | 0 of 30 |
| 30 ms after the first tap | full | 3 of 30 | 0 of 30 |
| Together with the first tap | 6 times slower | 30 of 30 | 0 of 30 |
| 50 ms after | 6 times slower | 17 of 30 | 0 of 30 |
| 120 ms after | 6 times slower | 15 of 30 | 0 of 30 |
| 150 ms after | 20 times slower | 22 of 30 | 0 of 30 |
| 300 ms after | 20 times slower | 15 of 30 | 0 of 30 |

On a slow or busy phone that is an ordinary second touch. A person who waits to
see the menu before touching outside it is much less likely to hit the gap.

## Other browsers

The same page was opened in Playwright's WebKit and Firefox, by touch and by
mouse. With the fix the opening press never closed the menu and the next press
outside did, 20 of 20 in each, with and without held timers. Without it, both
left the menu open whenever the timers were held. Nobody has checked it on a
real phone.

## If it comes back

- Check that the patch is installed: `mise run guards -- --only patched-dependencies`.
- If the new test passes and the original one fails, the cause is a different
  one. Keep the Playwright trace and compare the time of the touch with the
  time the menu appeared.
- happy-dom does not set `window.event`, so a unit test cannot show that the
  opening press is skipped. The browser tests do: without that line, both touch
  tests fail every time.

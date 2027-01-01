# Wayland fractional scale: the bootstrap window's capture was one pixel wider (`electron-main.spec.ts`)

- **ID:** 9813
- **Status:** open
- **Date observed:** 2026-11-11 to 2026-11-16
- **Base:** `a8b89f1541e7abb6af36d45121593ae14640a3ca`.
- **Observed head:** branch `legacy-retirement-8d61cbbc6765-r1` at
  `a8b29f805` (the round 3 review run). The test bundles
  `apps/desktop/electron/toolchain-bootstrap-window.ts` on its own; neither
  that file nor anything it imports (`app-constants.ts`,
  `@orkestrator/protocol/agent-platforms`, the type-only
  `@orkestrator/toolchain/manager`) changes on this branch, and the branch
  does not change the spec.
- **Test:** `bootstrap window repaints a resized native Wayland surface at
  fractional scale` in `e2e/agent-testing/electron-main.spec.ts` (line 1011).
- **Failure:** `expect(rendering.captureSize).toEqual({ width:
  Math.round(contentWidth * scaleFactor), … })` received a width one pixel
  larger than expected (1897 for 1896; once 942 for 941). Height matched.
- **Original command:** `mise run test:agent:electron`, one worker, on the
  signed-in user's Hyprland display (fractional scale) of a Linux host shared
  with other worktrees.

## Observations

The same assertion, off by one pixel in width, failed in `test:agent:electron`
runs from other worktrees before this branch existed (the logged runner's
artifacts under `/tmp/orkestrator-test-run.*`):

| Date (local) | Run artifact | Received / expected width |
| --- | --- | --- |
| 2026-11-11 03:11 | `orkestrator-test-run.nuap21` | 1897 / 1896 |
| 2026-11-11 19:05 | `orkestrator-test-run.GGlC5Y` | 1897 / 1896 |
| 2026-11-13 16:29 | `orkestrator-test-run.WPeOe5` | 1897 / 1896 |
| 2026-11-14 03:40 | `orkestrator-test-run.8YDIh7` | 942 / 941 |
| 2026-11-14 04:01 | `orkestrator-test-run.pAuKm1` | 1897 / 1896 |

On this branch it failed in the round 3 review run (2026-11-16, 1897 / 1896).
Run alone with `ORKESTRATOR_AGENT_TEST_HEADLESS_ELECTRON=1` at `110e89020` it
passed; the full `mise run test:agent:electron` rerun with the same variable
at that commit failed it again (942 / 941). The test drives a native Wayland
surface in both modes, so headless does not take the display's scale out of
it.

## Hypothesis (unproven)

The expected size rounds `contentWidth * scaleFactor` once, while the
compositor sizes the surface's buffer from its own fractional-scale
arithmetic (Wayland's `wp_fractional_scale` works in 1/120 steps), so the two
can disagree by a pixel at some window widths. That would make the
assertion's exact equality too strict for a display-dependent width, but it
has not been checked against the compositor's value. Do not loosen the
assertion until a failing run records the content width and scale that
produced it.

## Note, 2026-12-08 (case stays open)

`mise run flaky:stale -- --group electron-and-desktop` listed this case (last
observed 2026-11-16). It is skipped everywhere except a Linux Wayland display
(all seven Xvfb Electron qualification runs since 2026-11-25 skip it), so
there is no later evidence for or against it.

What the recorded numbers show. The scale is forced to 1.25
(`--force-device-scale-factor=1.25`). The expected widths 1896 and 941 come
from content widths of 1517 and 753 DIPs. The received widths, 1897 and 942,
are physical widths whose DIP size is 1517.6 and 753.6, which is what
Chromium reports as 1517 and 753 if it floors physical pixels to DIPs. The
test's `Math.round(contentWidth × 1.25)` then cannot give back every physical
width. At 1.25, a width of 5k + 1 or 5k + 2 pixels comes back one pixel short;
both recorded widths are of the second kind (1897 = 5 × 379 + 2,
942 = 5 × 188 + 2). The tiling compositor picks the window's physical width,
not the test, so whether a run fails depends on the tile's width. Both
recorded failures fit this exactly. Rounding to the nearest DIP instead of
flooring would have given expected widths of 1898 and 943, which does not
match.

What is needed before changing anything. A run on a fractional-scale Wayland
display that records the window's physical width next to `contentWidth`, to
confirm the floor. Then compare the capture with the exact physical size the
renderer reports, for example
`ResizeObserver`'s `devicePixelContentBoxSize` on the root element, rather than
recomputing it from DIPs. That keeps an exact equality instead of widening the
assertion. Neither was possible in this sweep: this host is macOS, and the
only Wayland displays are users' signed-in desktops, which this sweep does
not use. No code changed.

## macOS investigation (2026-12-16, still open)

Base `fc552f5ce`, macOS arm64. The [0470](0470-electron-launch-title-timeout-under-load.md)
baseline selected this case twice on one Playwright worker. The existing
Linux Wayland guard skipped both runs. The full owner rerun skipped it twice more. No native surface was sampled.

Checked both widths with a logged Bun arithmetic probe. The first check
that the two candidate widths would floor to the same DIP failed. In fact,
under the proposed floor conversion the physical width must be in
`[1.25 × dip, 1.25 × (dip + 1))`. The corrected check passed for both pairs.
For 1517 DIPs that interval contains only 1897 and for 753 only 942.
The expected 1896 and 941 floor to **1516** and **752** DIPs respectively.
This strengthens the explanation conditional on flooring. It cannot establish
how the compositor sized the buffer or whether the capture and bounds came
from the same frame. Keep the exact assertion pending a Linux fractional
Wayland run recording the settled renderer device-pixel box, capture and
window content sizes together.

## A different failure at a display scale of 125% (2026-12-23, still open)

At `d27ab3c5f` the case failed on a signed-in Hyprland desktop (`eDP-1`, scale
1.25) by a whole scale factor, not by a pixel: 1407 x 1049 captured, 1125 x 839
expected, and 1125 x 1.25 is 1406.25. The spec forces a scale of 1.25, which
the display's own scale then multiplies.

Reproduced on a private headless sway 1.12 (`WLR_BACKENDS=headless`), with only
the output's scale changed: at scale 1 it passed, at scale 1.25 it failed with
the same four numbers. Give this case a Wayland display at scale 1. This does
not explain the one-pixel failures above.

Seen again the same day at base `0fc289553933619d741a145f9b25f690f543647b`, on a
Hyprland laptop whose monitor has scale 1.25: 938 x 458 captured, 750 x 366
expected, the expected size times 1.25 again. On a private headless sway display
at scale 1 the unchanged test passed.

## Investigation (2026-12-30, stays open)

Base `575588b6d`, a 16-core x64 Linux machine, load average 20 to 50 from other work.

Not run: needs a Wayland display at a fractional scale.

## A third failure, by 146 pixels, on a signed-in desktop (2026-12-30, still open)

The Test step ran `mise run test:agent:electron` at `10528d538` from a shell on
the 16-core x64 Linux machine's signed-in Hyprland session (one fallback monitor, 1920x1080, scale 1).
The case failed earlier than before, at `Math.abs(innerWidth - contentWidth) <= 2`,
with a difference of 146. The run did not record the two widths. A tiling
compositor may resize the window between the two reads, but nothing recorded
shows that it did.

The task now starts the suite on a private Xvfb display when the shell is on a
Wayland desktop, where this case skips, as it does in CI. To run it, set
`ORKESTRATOR_AGENT_TEST_ELECTRON_DISPLAY=desktop` on a Wayland display of your
own. The private headless sway at scale 1 above passed; sway is not installed on
that machine.

# The iPhone keyboard dismissal test sets time stamps the script cannot see

- **ID:** 10814
- **Status:** resolved
- **Date observed:** 2026-12-26
- **Test:** `RemoteWebViewPolicyTests.testWorkspaceKeyboardDismissalWithoutFormToolbar`
- **File:** `apps/ios/OrkestratorMobileTests/OrkestratorMobileTests.swift`
- **Failure:** `XCTAssertEqual failed: ("Optional("editor lost focus to a non-tap")") is
  not equal to ("Optional("ok")")`. It failed on iOS 26.5 and 27.0 on 2026-12-26, on
  `main` too ([iOS README](../../../../apps/ios/README.md)), and on iOS 27.2 on
  2026-12-30 at base `fb076263b`. It is not a flake: it fails every time. It looked like
  one because the default suites do not run the iOS tests.

## Resolution (2026-12-30)

- **Root cause:** the app injects its dismissal script into WebKit's separate
  `.defaultClient` content world, while the test sent its made-up gestures from the
  page's own world. Each world has its own wrapper for an event, so the `timeStamp` the
  test set was invisible to the script, which read the real time. The simulated 600 ms
  press looked like an instant tap, and the script rightly dismissed the keyboard. The
  app was correct; the test was wrong.
- **Fix:** the test sends its gestures from `.defaultClient`. Its checks are unchanged.
- **Reproduced:** yes — it failed in the simulator before the change and passed after.
  With the app's 500 ms tap limit raised to 5,000 ms the fixed test fails again, so it
  still guards that limit.
- **Stress:** 20 of 20 launches in an iOS 27.2 simulator under
  `bun scripts/test-under-contention.ts --burners 18`, beside the Electron spec and a
  watcher test, load average 52. All 44 tests of the class passed once.
- **Limits:** `mise run test:ios` itself could not run. The Mac's CoreSimulator
  (1174.21) was older than its Xcode 27.3 needs (1215.3), so `xcrun simctl` waits on
  Xcode's first-launch setup. The tests were built with `xcodebuild build-for-testing`
  and started with the installed CoreSimulator's own `simctl launch`, with
  `libXCTestBundleInject.dylib` inserted.

## Why `mise run test:ios` gave no result (2026-12-31)

- **Cause:** with Xcode's first-launch setup unfinished, `xcrun simctl list` starts
  `xcodebuild -runFirstLaunch` and waits for it. That setup needs an administrator, so
  the command printed nothing until its two-hour limit, twice.
- **Reproduced:** `xcodebuild -checkFirstLaunchStatus` exits 69 at once on that Mac, and
  `xcrun simctl list devices available --json` had printed nothing when it was stopped
  after 15 seconds, with a `-runFirstLaunch` process it had started still running.
- **Fix:** `scripts/test-ios.ts` and `scripts/run-ios-simulator.ts` make that check
  before they call `simctl`. They stop with status 1 and name the missing setup.
- **Still missing:** the whole iOS suite through `mise run test:ios`, on a Mac whose
  Xcode setup is finished (`sudo xcodebuild -runFirstLaunch`).

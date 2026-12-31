# Orkestrator for iOS

The iOS app is a SwiftUI shell around the responsive Orkestrator web interface served by the remote backend. It validates remote credentials natively, stores all saved connection profiles in iOS Keychain, signs the `WKWebView` in through the gateway's existing HttpOnly cookie flow, and keeps nothing of that web session between launches except the interface's own files (see [What stays on the device](#what-stays-on-the-device)).

The workspace hides WebKit’s Previous, Next and Done toolbar above the keyboard. Tap a blank area outside the field or drag down over the keyboard to dismiss it. A tap on a terminal or code editor keeps the keyboard: those widgets focus a hidden helper beside their visible surface, so the script treats an `.xterm`, `.monaco-editor` or `[data-keyboard-owner]` ancestor of the focused field as part of the field. The native connection editor keeps its standard keyboard controls.

## Requirements

- Xcode 26 or newer
- iOS 17 or newer
- Tailscale connected on the iPhone and remote machine
- Orkestrator **Settings > Web client > Allow web access** enabled
- The tailnet HTTPS origin and gateway token shown by Orkestrator

## What stays on the device

Over a slow link the interface's own scripts, styles and fonts are most of a cold launch, about 4.7 MB before compression. On iOS 18.4 and later the app keeps them, so a relaunch against an unchanged server normally downloads none of them again, and an updated server sends only the files that changed.

| Kept between launches | Not kept |
| --- | --- |
| Saved servers and their tokens, in the Keychain | Cookies, including the gateway's session cookie |
| The interface's hashed files (`/assets/<name>-<hash>.<ext>`) of saved servers, at most 96 MB | Page storage: local storage, IndexedDB, Cache Storage, service workers |
| | API answers, transcripts, project data |
| | The interface's page itself (`index.html`), which names the current files |
| | Service previews and every other page or file they load |

Why only those files: they are the same for every user of a release, hold no user data, and carry their content hash in the name, so a kept one is never out of date. Everything else can hold private data or act as a credential.

- Only the server you open may add files. A service preview or another saved server's address may not.
- WebKit keeps its files by server address and full URL. Files of one server are never used for another, not even on another port of the same host.
- Forgetting a server deletes its kept files at once, and again over the next seconds, because WebKit writes some of a closing page's files late. It also ends that server's page and clears its page storage.
- Above 96 MB the least recently used files are deleted, at launch and while the app runs.
- Each launch deletes everything else from the store before WebKit opens it. Page storage of the last session is therefore in the app's private container until the app is next opened, but no page ever sees it, and it is left out of backups.
- WebKit writes files about a second after it downloads them. The app asks iOS for five more seconds when it leaves the screen, but one that is ended within a second or two of loading them downloads the missing ones once more.
- When the app cannot confirm any of this, including that the files are left out of backups, and on iOS before 18.4, it uses an ephemeral session, which keeps nothing.

How it works and why it was built this way is in [renderer security, What the iOS app keeps](../../docs/architecture/renderer-security.md#what-the-ios-app-keeps-between-launches).

On cellular, a personal hotspot or in Low Data Mode the app tells the page, which then stops fetching code ahead of use.

## Run

From the repository root, build, install, and launch the default iPhone simulator with:

```bash
mise run dev:ios
```

Choose another installed simulator by name with:

```bash
mise run dev:ios --device "iPhone 17 Pro Max"
```

Alternatively:

1. Open `OrkestratorMobile.xcodeproj` in Xcode.
2. Select your development team under **Signing & Capabilities**.
3. Choose an iPhone or simulator and run the `OrkestratorMobile` scheme.
4. Enter only the HTTPS origin, for example `https://workstation.tailnet.ts.net`, and the gateway token.

The first successful connection is saved with `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, so it is unavailable while the device is locked and is not migrated through backups. A saved token is never written to `UserDefaults` or local storage and is never handed to JavaScript. Each app process starts a WebKit session without cookies or page storage and exchanges the Keychain token for the backend's HttpOnly session cookie.

On every cold launch, the native app asks which saved server to open. Returning to an app that is already running keeps the current server. Saved servers also appear in the existing server switcher inside Orkestrator's mobile sidebar, which works through the native Keychain store. **New connection** there opens this app's own editor, so the token for another machine is typed into the app and never into the current server's page. When a page asks to add, replace, switch to or forget a saved server, the app asks first with a native alert that names the server by its address; Cancel, no answer within a minute, or the page navigating away refuses the request. The forms in **Settings > Machines** that save a server on this device (Add machine with **Save on this device only**, **Save on this device**, **Add an HTTPS address** and **Replace token**) open the same editor with the address filled in; it names the server that asked, keeps that server open, and saving there is the answer, so no second question follows. Closing the editor saves nothing. Adding a machine to the command node still takes its token in the page, because the command node keeps it. The rules are in [renderer security, iOS app](../../docs/architecture/renderer-security.md#ios-app).

If the active server is offline or its credential has expired, use **Switch saved server** on the native failure screen to reach another Keychain-backed connection without re-entering its token. Each entry shows the hostname and the full address, so servers on different ports of one host can be told apart.

Forgetting a server deletes its kept interface files and its known session cookie, and makes a best-effort logout request only to the origin that issued it. Cookie ownership is recorded during native login, independently of saved servers, because cookies ignore ports. An unknown cookie is never sent to a logout endpoint; it is removed locally when no saved server on that host needs it. A known cookie from another port is preserved. A slow or failed logout does not delay forgetting; a session that cannot be revoked ends at the backend's own expiry.

If the Keychain cannot be read, for example while the device is locked, the app shows an empty list and says the saved servers have not been removed. It reads again when it returns to the foreground and before any save, and it refuses to save while the read still fails, because a save replaces the whole vault. Only malformed data can be replaced: connecting again overwrites it. If a draft was refused, foreground recovery keeps its address and token in the editor so it can be retried. Selecting a saved server instead clears the draft token.

An opaque cover shows whenever the scene is not active, so the snapshot iOS keeps for the app switcher should not show the screen. It also appears during brief interruptions such as Control Center. The device check is in the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md) (from to-do 5601, retired 2026-11-10).

Run the native unit tests on an installed simulator with:

```bash
mise run test:logged -- --name ios-tests -- mise run test:ios
```

If the runner reports that the Xcode license has not been accepted, it stops before Swift compilation and no test assertions execute. Open Xcode, review and accept its license, and complete first-launch setup before rerunning the command. An exit caused by this prerequisite leaves iOS validation incomplete; it is not an assertion failure.

If Xcode's first-launch setup is unfinished, for example because the Mac's CoreSimulator is older than its Xcode needs, `mise run test:ios` and `mise run dev:ios` stop at once and say so. They ask `xcodebuild -checkFirstLaunchStatus` first, because `xcrun simctl` would start that setup itself and wait for it without printing anything. An administrator finishes it with `sudo xcodebuild -runFirstLaunch`. No test ran, so this leaves iOS validation incomplete as well.

If `xcodebuild` finds no eligible destination ("iOS 26.5 is not installed"), the simulator platform matching your Xcode's SDK is missing, even when older simulator runtimes are installed. Install it under **Xcode > Settings > Components**. This too leaves iOS validation incomplete.

On an Apple silicon Mac, the equivalent command-line setup is:

```bash
xcodebuild -downloadPlatform iOS -architectureVariant arm64
mise run test:logged -- --name ios-tests -- mise run test:ios
```

The download is several gigabytes. Check `xcrun simctl runtime match list` if a downloaded runtime still does not satisfy Xcode: its build number must satisfy the SDK's runtime mapping, and `xcrun simctl runtime scan-and-mount` can reconcile an installed image that is not mounted. See [Apple's component installation guide](https://developer.apple.com/documentation/xcode/downloading-and-installing-additional-xcode-components).

This runs the repository's shared `OrkestratorMobile` scheme, including its app host and asset catalog; a separate `swiftc` host does not validate those project settings. On 2026-11-05 the scheme passed all 66 tests on iOS 26.2, built with Xcode 26.6. To-do 5601, task 1 (retired 2026-11-10; `git show 53340356c:docs/todo/cross-cutting/5601-ios-runtime-security-checks.md`) records the runtime setup, command and result bundle. Device and signed-release checks are in the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md). To-do 5602 (deleted 2026-11-06) recorded a later run of 98 tests with the catalog left out, on a Mac without the iOS 26.5 runtime; it does not validate the catalog. On 2026-11-13 the scheme, with `BridgeConsentTests` and `WebInspectorTests`, built for testing with Xcode 27.2 (`xcodebuild build-for-testing -destination 'generic/platform=iOS Simulator'`), but that Mac had no simulator runtime, so no test ran; the run is in the [manual-test checklist](../../docs/todo/manual-test/7568-manual-test-checklist.md) (6300 task 4 and 5600 tasks 1–2, both retired). On 2026-11-16 the scheme, with the `BridgeConsentTests` cases for the Settings > Machines native editor, built for testing the same way with Xcode 27.2, but that Mac's CoreSimulator was older than its Xcode needed, so again no test ran; that run is in the same checklist (8000 task 1, retired).

The 2026-11-16 review follow-up adds a controlled validation race: withdraw the page's editor request while validation is suspended, then let validation succeed. It checks that the credential is persisted once, the active server stays selected, the editor closes, and the page receives only one refusal. The complete scheme built for testing with this case included. A fresh `mise run test:ios` attempt did not reach XCTest: Xcode's `simctl` wrapper found CoreSimulator 1051.55 instead of its required 1174.21 and entered first-launch setup; the logged runner stopped it after five minutes without output. This is still an unexecuted native test, covered by the existing 8000 simulator item in the manual-test checklist above.

On 2026-12-26 the scheme built with `xcodebuild build-for-testing`, and all 165 tests of that build ran on simulators with iOS 27.0 and iOS 26.5: 164 passed on each. `RemoteWebViewPolicyTests.testWorkspaceKeyboardDismissalWithoutFormToolbar` failed on both, as it already did on `main`. After the review of that change, the classes it touches ran again on both through a stand-in runner, because `xcrun simctl` on that Mac waited for a newer CoreSimulator; the same single test failed. That runner cannot record attachments, so `PrivacyCoverTests` did not run again. That test was fixed on 2026-12-30 (flake [10814](../../docs/tests/flaky-tests/electron-and-desktop/10814-ios-keyboard-dismissal-content-world.md)).

`InterfaceCacheTests` covers what is kept: the file cleaning, the rules, forgetting a server, the fallbacks, and a real WebKit session over HTTPS closed and opened again. `CacheableServer.swift` is its loopback server; the certificate and key in it are for these tests only.

Plain HTTP and invalid TLS certificates are intentionally rejected. Use Tailscale Serve HTTPS as described in the repository root README.

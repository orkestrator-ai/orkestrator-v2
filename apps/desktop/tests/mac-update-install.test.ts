import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import type { MacInstallNotice } from "../electron/mac-install-notice";
import {
  MAC_INSTALL_RECORD_FILE,
  MAC_INSTALL_STALE_MS,
  createMacUpdateInstall,
  macInstallFailureMessage,
  readBundleIdentifier,
  type MacUpdateInstallOptions,
} from "../electron/mac-update-install";

const LABEL = "com.example.app.ShipIt";
const SHIPIT = `/Applications/Example.app/Contents/Frameworks/Squirrel.framework/Resources/ShipIt ${LABEL} /state`;
const REQUEST = "Detected this as an install request";
const BEGIN = "Beginning installation";
const REOPENED =
  'Installation cancelled: Error Domain=SQRLInstallerErrorDomain Code=-9 "App Still Running Error" UserInfo={NSFilePath=/private/example}';

let root: string;
let logs: LogCapture;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "mac-update-install-"));
  mkdirSync(path.join(root, LABEL));
  logs = captureLogs();
});
afterEach(() => {
  logs.restore();
  rmSync(root, { recursive: true, force: true });
});

const logPath = () => path.join(root, LABEL, "ShipIt_stderr.log");
const shipIt = (pid: number, ...messages: string[]) =>
  appendFileSync(
    logPath(),
    messages.map((message) => `2026-12-31 15:46:26.683 ShipIt[${pid}:1] ${message}\n`).join(""),
  );

function create(overrides: Partial<MacUpdateInstallOptions> = {}) {
  const showNotice = mock((_notice: MacInstallNotice) => undefined);
  const install = createMacUpdateInstall({
    bundleIdentifier: "com.example.app",
    productName: "Example",
    currentVersion: "1.0.0-beta",
    dataDir: root,
    cachesDir: root,
    tempDir: root,
    appPath: "/Applications/Example.app",
    executablePath: "/Applications/Example.app/Contents/MacOS/Example",
    sleep: () => undefined,
    describeProcess: () => `S<   ${SHIPIT}`,
    showNotice,
    ...overrides,
  });
  return { install, showNotice };
}

describe("a launch while the installer works", () => {
  test("says so, asks to be opened afterwards and gives way", () => {
    shipIt(10, REQUEST, BEGIN);
    const { install, showNotice } = create();
    expect(install.yieldToInstall()).toBe(true);
    expect(showNotice).toHaveBeenCalledTimes(1);
    expect(showNotice.mock.calls[0]![0]).toMatchObject({
      label: LABEL,
      reopen: true,
      appPath: "/Applications/Example.app",
      message: expect.stringContaining("still installing an update"),
    });
  });

  test("starts normally with no install, a finished one or a failed one", () => {
    expect(create().install.yieldToInstall()).toBe(false);
    shipIt(10, REQUEST, BEGIN, "On main thread and launching: file:///Applications/Example.app/");
    expect(create().install.yieldToInstall()).toBe(false);
    shipIt(11, REQUEST, BEGIN, REOPENED);
    const { install, showNotice } = create();
    expect(install.yieldToInstall()).toBe(false);
    expect(showNotice).not.toHaveBeenCalled();
  });

  test.each([
    ["crashed", ""],
    ["was stopped", `T    ${SHIPIT}`],
    ["is a zombie", "Z    (ShipIt)"],
    ["left its process ID to another program", "S    /usr/bin/example"],
    ["belongs to another app", `S    ${SHIPIT.replaceAll(LABEL, "com.other.app.ShipIt")}`],
  ])("starts normally when the installer %s", (_name, process) => {
    shipIt(10, REQUEST, BEGIN);
    const { install, showNotice } = create({ describeProcess: () => process });
    expect(install.yieldToInstall()).toBe(false);
    expect(showNotice).not.toHaveBeenCalled();
  });

  test("starts normally when the installer has hung", () => {
    shipIt(10, REQUEST, BEGIN);
    const at = Date.now() - MAC_INSTALL_STALE_MS - 1_000;
    utimesSync(logPath(), at / 1000, at / 1000);
    expect(create().install.yieldToInstall()).toBe(false);
  });

  test("waits briefly for an installer that is about to begin", () => {
    shipIt(10, REQUEST);
    let naps = 0;
    const sleep = () => {
      naps += 1;
      if (naps === 3) shipIt(10, BEGIN);
    };
    expect(create({ sleep }).install.yieldToInstall()).toBe(true);
    expect(naps).toBe(3);
  });

  test("does not wait for an installer that is waiting for this launch", () => {
    shipIt(10, REQUEST);
    let naps = 0;
    const { install } = create({ sleep: () => void (naps += 1) });
    expect(install.yieldToInstall()).toBe(false);
    expect(naps).toBeLessThanOrEqual(15);
  });

  test("reads the log Squirrel.Mac numbered when the first was not writable", () => {
    writeFileSync(logPath(), "");
    utimesSync(logPath(), 1, 1);
    writeFileSync(`${logPath()}.1`, `a b ShipIt[10:1] ${REQUEST}\na b ShipIt[10:1] ${BEGIN}\n`);
    expect(create().install.isInstalling()).toBe(true);
  });
});

describe("quitting with an update staged", () => {
  test("says once that the update installs after the app closes", () => {
    const { install, showNotice } = create();
    install.recordStaged("1.1.0-beta");
    shipIt(10, REQUEST);
    install.announceQuit();
    install.announceQuit();
    expect(showNotice).toHaveBeenCalledTimes(1);
    const { message, reopen } = showNotice.mock.calls[0]![0];
    expect(message).toContain("Example 1.1.0-beta will install after the app closes");
    expect(message).toContain("several minutes");
    expect(message).toContain("do not open Example until this message closes");
    expect(reopen).toBe(false);
  });

  test("says that the app opens by itself after Restart Now", () => {
    shipIt(10, REQUEST);
    writeFileSync(path.join(root, LABEL, "ShipItState.plist"), '{"launchAfterInstallation":true}');
    const { install, showNotice } = create();
    install.announceQuit();
    expect(showNotice.mock.calls[0]![0].message).toContain("opens by itself");
  });

  test("says nothing without a waiting installer, or while logging out", () => {
    const idle = create();
    idle.install.announceQuit();
    expect(idle.showNotice).not.toHaveBeenCalled();
    shipIt(10, REQUEST);
    const leaving = create();
    leaving.install.stayQuiet();
    leaving.install.announceQuit();
    expect(leaving.showNotice).not.toHaveBeenCalled();
  });

  test("a message that cannot be shown never stops the quit", () => {
    shipIt(10, REQUEST);
    const { install } = create({
      showNotice: () => {
        throw new Error("spawn failed");
      },
    });
    expect(() => install.announceQuit()).not.toThrow();
    expect(logs.lines.join("\n")).toContain("install.notice-failed");
  });
});

describe("the start after an install", () => {
  test("reports a failure once, and logs its domain, code and versions but no paths", () => {
    shipIt(9, REQUEST, BEGIN, 'Installation error: Error Domain=NSPOSIXErrorDomain Code=28 "old"');
    create().install.recordStaged("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, REOPENED);
    const { install } = create();
    expect(install.takeFailure()).toEqual({
      fromVersion: "1.0.0-beta",
      toVersion: "1.1.0-beta",
      reason: "app-reopened",
    });
    expect(install.takeFailure()).toBeNull();
    const written = logs.lines.join("\n");
    expect(written).toContain("install.failed");
    for (const part of [
      "SQRLInstallerErrorDomain",
      "-9",
      "app-reopened",
      "1.0.0-beta",
      "1.1.0-beta",
    ])
      expect(written).toContain(part);
    expect(written).not.toContain("/private/example");

    // The same update fails again after the next quit.
    shipIt(11, REQUEST, BEGIN, 'Installation error: Error Domain=NSPOSIXErrorDomain Code=28 "x"');
    expect(create().install.takeFailure()?.reason).toBe("disk-full");
  });

  test("an older failure is not blamed on an update that was never attempted", () => {
    shipIt(9, REQUEST, BEGIN, REOPENED);
    const { install } = create();
    install.recordStaged("1.1.0-beta");
    shipIt(10, REQUEST);
    expect(install.takeFailure()).toBeNull();
  });

  test("an installer that died half way is a failure, one still at work is not", () => {
    create().install.recordStaged("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN);
    expect(create().install.takeFailure()).toBeNull();
    expect(create({ describeProcess: () => "" }).install.takeFailure()?.reason).toBe("stopped");
  });

  test("the new version clears the record", () => {
    create().install.recordStaged("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, "Installation completed successfully");
    const { install } = create({ currentVersion: "1.1.0-beta" });
    expect(install.takeFailure()).toBeNull();
    expect(() => readFileSync(path.join(root, MAC_INSTALL_RECORD_FILE))).toThrow();
    expect(logs.lines.join("\n")).toContain("install.completed");
  });

  test("a damaged record or a log that is gone never stops the start", () => {
    writeFileSync(path.join(root, MAC_INSTALL_RECORD_FILE), "null");
    expect(create().install.takeFailure()).toBeNull();
    create().install.recordStaged("1.1.0-beta");
    rmSync(path.join(root, LABEL), { recursive: true });
    expect(create().install.takeFailure()).toBeNull();
    expect(create().install.yieldToInstall()).toBe(false);
  });
});

test("every reason is explained with what to do next", () => {
  const { message, detail } = macInstallFailureMessage(
    { fromVersion: "1.0.0", toVersion: "1.1.0", reason: "app-reopened" },
    "Example",
  );
  expect(message).toBe("Example 1.1.0 was not installed");
  expect(detail).toContain("opened while the update was being installed");
  expect(detail).toContain("Try Again");
});

test("the bundle identifier comes from the app's Info.plist", () => {
  const contents = path.join(root, "Example.app", "Contents");
  mkdirSync(path.join(contents, "Resources"), { recursive: true });
  expect(readBundleIdentifier(path.join(contents, "Resources"))).toBeNull();
  writeFileSync(
    path.join(contents, "Info.plist"),
    "<dict><key>CFBundleIdentifier</key>\n\t<string>com.example.app</string></dict>",
  );
  expect(readBundleIdentifier(path.join(contents, "Resources"))).toBe("com.example.app");
});

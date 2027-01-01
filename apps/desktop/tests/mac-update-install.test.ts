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
import {
  MAC_INSTALL_FAILURE_REASONS,
  type MacInstallFailureReason,
} from "@orkestrator/protocol/mac-install-failure";
import type { MacInstallNotice } from "../electron/mac-install-notice";
import {
  MAC_INSTALL_BEGIN_LIMIT_MS,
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

/** When every line `shipIt` writes was logged. */
const LOGGED_AT = new Date(2026, 11, 31, 15, 46, 26, 683).getTime();
const HUNG_FOR = MAC_INSTALL_STALE_MS + 1_000;
const FULL_DISK = 'Installation error: Error Domain=NSPOSIXErrorDomain Code=28 "x"';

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
    launchedAt: LOGGED_AT + 1_000,
    lastWake: () => 0,
    sleep: () => undefined,
    describeProcess: () => `S<   ${SHIPIT}`,
    showNotice,
    ...overrides,
  });
  /** An update that was downloaded and that Squirrel.Mac accepted. */
  const stage = (version: string) => {
    install.recordDownloaded(version);
    install.recordStaged();
  };
  return { install, stage, showNotice };
}
/** The entries logged for failed attempts, in order. */
const failures = () =>
  logs
    .records()
    .filter(({ event }) => event === "install.failed")
    .map(({ fields }) => fields?.reason);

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
    const at = Date.now() - HUNG_FOR;
    utimesSync(logPath(), at / 1000, at / 1000);
    expect(create().install.yieldToInstall()).toBe(false);
    // Nor does a sleep long ago, or before the installer's last line, excuse it.
    for (const wokeAt of [Date.now() - HUNG_FOR, at - 1_000])
      expect(create({ lastWake: () => wokeAt }).install.yieldToInstall()).toBe(false);
  });

  test("gives way to an installer that slept along with the Mac", () => {
    shipIt(10, REQUEST, BEGIN);
    const at = Date.now() - 8 * 60 * 60 * 1000;
    utimesSync(logPath(), at / 1000, at / 1000);
    const lastWake = () => Date.now() - 5_000;
    const { install } = create({ lastWake });
    expect(install.isInstalling()).toBe(true);
    expect(install.yieldToInstall()).toBe(true);
    const stopped = create({ lastWake, describeProcess: () => `T    ${SHIPIT}` });
    expect(stopped.install.yieldToInstall()).toBe(false);
  });

  test("leaves again when the installer noticed it first and cancelled", () => {
    shipIt(10, REQUEST, BEGIN, REOPENED);
    const { install, showNotice } = create({
      launchedAt: LOGGED_AT - 200,
      describeProcess: () => "",
    });
    expect(install.yieldToInstall()).toBe(true);
    expect(showNotice.mock.calls[0]![0].reopen).toBe(true);
    // The launch that follows was not the cause, so it stays and reports it.
    expect(create({ describeProcess: () => "" }).install.yieldToInstall()).toBe(false);
  });

  test("an error that is not about this launch does not send it away", () => {
    shipIt(10, REQUEST, BEGIN, FULL_DISK);
    expect(create({ launchedAt: LOGGED_AT - 200 }).install.yieldToInstall()).toBe(false);
  });

  describe("just after the app quit, with an installer slow to begin", () => {
    const QUIT_AT = LOGGED_AT + 60_000;
    const at = (time: number, overrides: Partial<MacUpdateInstallOptions> = {}) =>
      create({ now: () => time, ...overrides });
    beforeEach(() => {
      const quitting = at(QUIT_AT);
      quitting.stage("1.1.0-beta");
      shipIt(10, REQUEST);
      quitting.install.announceQuit();
    });

    test("gives way at once, however often it is opened", () => {
      const sleep = mock(() => undefined);
      expect(at(QUIT_AT + 5_000, { sleep }).install.yieldToInstall()).toBe(true);
      expect(at(QUIT_AT + 9_000, { sleep }).install.yieldToInstall()).toBe(true);
      expect(sleep).not.toHaveBeenCalled();
    });

    test("starts once the installer has had its time, and stays started", () => {
      const late = QUIT_AT + MAC_INSTALL_BEGIN_LIMIT_MS;
      expect(at(late).install.yieldToInstall()).toBe(false);
      // That launch runs now, and the installer waits for it: the quit is over.
      expect(at(QUIT_AT + 5_000).install.yieldToInstall()).toBe(false);
    });

    test("starts when the installer is gone", () => {
      const gone = { describeProcess: () => "" };
      expect(at(QUIT_AT + 5_000, gone).install.yieldToInstall()).toBe(false);
    });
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
    // Prepared, but no quit was recorded.
    create().stage("1.1.0-beta");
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
    const { install, stage, showNotice } = create();
    stage("1.1.0-beta");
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

  test("says it on the final quit when the installer appeared while the quit was held", () => {
    const { install, showNotice } = create();
    install.announceQuit();
    expect(showNotice).not.toHaveBeenCalled();
    shipIt(10, REQUEST);
    install.announceQuit();
    install.announceQuit();
    expect(showNotice).toHaveBeenCalledTimes(1);
  });

  test("says nothing about an install that was cancelled while the app ran", () => {
    shipIt(10, REQUEST, BEGIN, REOPENED);
    const { install, showNotice } = create({ launchedAt: LOGGED_AT - 1_000 });
    install.announceQuit();
    expect(showNotice).not.toHaveBeenCalled();
  });

  test("names the update the installer has, not one Squirrel.Mac refused", () => {
    const { install, stage, showNotice } = create();
    stage("1.1.0-beta");
    shipIt(10, REQUEST);
    // Downloaded, and then not accepted: the installer still has the first.
    install.recordDownloaded("1.2.0-beta");
    install.announceQuit();
    expect(showNotice.mock.calls[0]![0].message).toContain("Example 1.1.0-beta will install");
    shipIt(10, BEGIN, FULL_DISK);
    expect(create().install.findFailure()).toMatchObject({
      toVersion: "1.1.0-beta",
      reason: "disk-full",
    });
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
  test("reports a failure until it is answered, and logs its domain, code and versions once but no paths", () => {
    shipIt(9, REQUEST, BEGIN, 'Installation error: Error Domain=NSPOSIXErrorDomain Code=28 "old"');
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, REOPENED);
    const { install } = create();
    const failure = {
      fromVersion: "1.0.0-beta",
      toVersion: "1.1.0-beta",
      reason: "app-reopened",
    } as const;
    expect(install.findFailure()).toEqual(failure);
    // Nobody saw it: a later start finds it again, without a second entry.
    expect(create().install.findFailure()).toEqual(failure);
    expect(failures()).toEqual(["app-reopened"]);
    install.settleFailure();
    expect(create().install.findFailure()).toBeNull();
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
    expect(create().install.findFailure()?.reason).toBe("disk-full");
  });

  test("logs every failed attempt, and asks about the last", () => {
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, REOPENED);
    shipIt(11, REQUEST, BEGIN);
    shipIt(12, REQUEST, "Resuming installation attempt 2", FULL_DISK);
    expect(create().install.findFailure()?.reason).toBe("disk-full");
    expect(failures()).toEqual(["app-reopened", "stopped", "disk-full"]);
    create().install.findFailure();
    expect(failures()).toHaveLength(3);
  });

  test("logs a failure that a later attempt made good, without asking about it", () => {
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, REOPENED);
    shipIt(11, REQUEST, "Resuming installation attempt 2", "Installation completed successfully");
    const updated = () => create({ currentVersion: "1.1.0-beta" }).install.findFailure();
    expect(updated()).toBeNull();
    expect(failures()).toEqual(["app-reopened"]);
    expect(logs.lines.join("\n")).toContain("install.completed");
    const count = logs.lines.length;
    expect(updated()).toBeNull();
    expect(logs.lines).toHaveLength(count);
  });

  test("a failure in a log that was numbered later is not lost", () => {
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, REOPENED);
    utimesSync(logPath(), 1, 1);
    writeFileSync(`${logPath()}.1`, `a b ShipIt[11:1] ${BEGIN}\na b ShipIt[11:1] ${FULL_DISK}\n`);
    expect(create().install.findFailure()?.reason).toBe("disk-full");
    expect(failures()).toEqual(["app-reopened", "disk-full"]);
  });

  test("a newer update takes the place of an unanswered failure", () => {
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, REOPENED);
    const { install, stage } = create();
    expect(install.findFailure()).not.toBeNull();
    install.recordDownloaded("1.2.0-beta");
    expect(install.findFailure()?.toVersion).toBe("1.1.0-beta");
    stage("1.2.0-beta");
    expect(install.findFailure()).toBeNull();
  });

  test("an older failure is not blamed on an update that was never attempted", () => {
    shipIt(9, REQUEST, BEGIN, REOPENED);
    const { install, stage } = create();
    stage("1.1.0-beta");
    shipIt(10, REQUEST);
    expect(install.findFailure()).toBeNull();
  });

  test("an installer that died half way is a failure, one still at work is not", () => {
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN);
    expect(create().install.findFailure()).toBeNull();
    expect(create({ describeProcess: () => "" }).install.findFailure()?.reason).toBe("stopped");
  });

  test("the new version clears the record", () => {
    create().stage("1.1.0-beta");
    shipIt(10, REQUEST, BEGIN, "Installation completed successfully");
    const { install } = create({ currentVersion: "1.1.0-beta" });
    expect(install.findFailure()).toBeNull();
    expect(() => readFileSync(path.join(root, MAC_INSTALL_RECORD_FILE))).toThrow();
    expect(logs.lines.join("\n")).toContain("install.completed");
  });

  test("a damaged record or a log that is gone never stops the start", () => {
    writeFileSync(path.join(root, MAC_INSTALL_RECORD_FILE), "null");
    expect(create().install.findFailure()).toBeNull();
    create().stage("1.1.0-beta");
    rmSync(path.join(root, LABEL), { recursive: true });
    expect(create().install.findFailure()).toBeNull();
    expect(create().install.yieldToInstall()).toBe(false);
  });
});

const EXPLANATIONS: Record<MacInstallFailureReason, string> = {
  "app-reopened": "was opened while the update was being installed",
  "update-missing": "Part of the downloaded update was missing",
  "disk-full": "not enough free disk space",
  "not-permitted": "did not allow the installer to replace the app",
  "not-verified": "could not be verified",
  stopped: "stopped before it had finished",
  unknown: "reported an error",
};
test.each(MAC_INSTALL_FAILURE_REASONS.map((reason) => [reason] as const))(
  "%s is explained with what to do next",
  (reason) => {
    const { message, detail } = macInstallFailureMessage(
      { fromVersion: "1.0.0", toVersion: "1.1.0", reason },
      "Example",
    );
    expect(message).toBe("Example 1.1.0 was not installed");
    expect(detail).toContain(EXPLANATIONS[reason]);
    expect(detail).toContain("still using version 1.0.0");
    expect(detail).toContain("Try Again");
  },
);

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

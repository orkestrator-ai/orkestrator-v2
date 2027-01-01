import { describe, expect, test } from "bun:test";
import { lastMadeAttempt, parseMacInstallLog } from "../electron/mac-install-log";

const line = (pid: number, message: string) =>
  `2026-12-31 15:46:26.683 ShipIt[${pid}:197673161] ${message}`;
const REQUEST = "Detected this as an install request";
const BEGIN = "Beginning installation";
const last = (...lines: string[]) => lastMadeAttempt(parseMacInstallLog(lines.join("\n")));

describe("parseMacInstallLog", () => {
  test("follows an install from the request to its end", () => {
    expect(parseMacInstallLog(line(10, REQUEST))).toMatchObject([{ pid: 10, phase: "waiting" }]);
    expect(last(line(10, REQUEST))).toBeNull();
    expect(last(line(10, REQUEST), line(10, BEGIN))).toMatchObject({ phase: "installing" });
    expect(last(line(10, REQUEST), line(10, "Resuming installation attempt 2"))?.phase).toBe(
      "installing",
    );
    expect(
      last(line(10, REQUEST), line(10, BEGIN), line(10, "Installation completed successfully")),
    ).toMatchObject({ phase: "installed", error: null });
  });

  test("an installer that is starting the updated app is done, though it still runs", () => {
    const launching = line(10, "On main thread and launching: file:///Applications/Example.app/");
    expect(last(line(10, REQUEST), line(10, BEGIN), launching)?.phase).toBe("installed");
    // The second ShipIt only starts the app; it is not an install.
    const attempts = parseMacInstallLog(
      [
        line(10, REQUEST),
        line(10, BEGIN),
        launching,
        line(11, "Detected this as a launch request"),
      ].join("\n"),
    );
    expect(attempts).toHaveLength(1);
  });

  test("reads the app that was reopened from ShipIt's own refusal", () => {
    expect(
      last(
        line(10, REQUEST),
        line(10, BEGIN),
        line(10, "Aborting update attempt because there are 1 running instances of the target app"),
        line(
          10,
          'Installation cancelled: Error Domain=SQRLInstallerErrorDomain Code=-9 "App Still Running Error" UserInfo={NSLocalizedDescription=App Still Running Error}',
        ),
        line(10, "ShipIt quitting"),
      ),
    ).toEqual({
      pid: 10,
      phase: "failed",
      error: { domain: "SQRLInstallerErrorDomain", code: -9 },
      reason: "app-reopened",
      failedAt: new Date(2026, 11, 31, 15, 46, 26, 683).getTime(),
    });
  });

  test("an error whose time cannot be read has none", () => {
    const text = "a b ShipIt[10:1] Beginning installation\na b ShipIt[10:1] Installation error: x";
    expect(parseMacInstallLog(text)).toMatchObject([{ phase: "failed", failedAt: null }]);
  });

  test.each([
    ["NSPOSIXErrorDomain Code=2", "update-missing"],
    ["NSPOSIXErrorDomain Code=28", "disk-full"],
    ["NSCocoaErrorDomain Code=640", "disk-full"],
    ["NSCocoaErrorDomain Code=513", "not-permitted"],
    ["NSPOSIXErrorDomain Code=5", "unknown"],
  ] as const)("a failed copy caused by %s is %s", (underlying, reason) => {
    // The underlying error follows on a line of its own.
    expect(
      last(
        line(10, REQUEST),
        line(10, BEGIN),
        line(
          10,
          'Installation error: Error Domain=SQRLInstallerErrorDomain Code=-1 "Failed to copy bundle" UserInfo={NSUserStringVariant=(',
        ),
        "    Copy",
        `), NSUnderlyingError=0x1 {Error Domain=${underlying} "x"}}`,
        line(10, "ShipIt quitting"),
      ),
    ).toMatchObject({ error: { domain: "SQRLInstallerErrorDomain", code: -1 }, reason });
  });

  test("names a failed signature and a staged copy that is gone", () => {
    expect(
      last(
        line(10, REQUEST),
        line(10, BEGIN),
        line(10, 'Installation error: Error Domain=SQRLCodeSignatureErrorDomain Code=-2 "x"'),
      ),
    ).toMatchObject({ reason: "not-verified" });
    expect(
      last(
        line(10, REQUEST),
        line(10, "Update bundle /a/Example.app no longer exists, aborting update"),
      ),
    ).toMatchObject({ phase: "failed", error: null, reason: "update-missing" });
  });

  test("giving up after several attempts keeps the error that caused them", () => {
    expect(
      last(
        line(10, REQUEST),
        line(10, BEGIN),
        line(
          10,
          'Installation error: Error Domain=NSPOSIXErrorDomain Code=28 "No space left on device"',
        ),
        line(11, REQUEST),
        line(11, "Too many attempts to install, aborting update"),
        line(11, "On main thread and launching: file:///Applications/Example.app/"),
      ),
    ).toMatchObject({ pid: 11, phase: "failed", error: { code: 28 }, reason: "disk-full" });
  });

  test("a log cut off before the request, and lines that are not ShipIt's, are read safely", () => {
    expect(last(line(10, BEGIN))).toMatchObject({ pid: 10, phase: "installing" });
    expect(parseMacInstallLog("ERROR: Unrecognized attribute string flag\n\ngarbage")).toEqual([]);
    expect(parseMacInstallLog(line(10, "ShipIt quitting"))).toEqual([]);
  });
});

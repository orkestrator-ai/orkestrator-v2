import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { MAC_INSTALL_NOTICE_SCRIPT, showMacInstallNotice } from "../electron/mac-install-notice";

const LABEL = "com.example.app.ShipIt";
const APP = "/Applications/Example App.app";
const EXECUTABLE = `${APP}/Contents/MacOS/Example App`;
const SHIPIT = `${APP}/Contents/Frameworks/Squirrel.framework/Resources/ShipIt ${LABEL} /state`;
const entry = (message: string) => `2026-12-31 15:46:26.683 ShipIt[10:1] ${message}\n`;

/** The real script in the real shell, with stand-ins for the system tools it calls. */
describe("the message shown during an install", () => {
  let root: string;
  const children: ChildProcess[] = [];
  const file = (name: string) => path.join(root, name);
  const calls = () => (existsSync(file("calls")) ? readFileSync(file("calls"), "utf8") : "");
  /** Waits until the script has looked at the processes `count` more times. */
  const looks = async (count: number) => {
    const seen = () => (existsSync(file("looks")) ? readFileSync(file("looks"), "utf8").length : 0);
    const target = seen() + count;
    await until(() => seen() >= target);
  };
  const processes = (...lines: string[]) =>
    writeFileSync(file("processes"), lines.map((line) => `${line}\n`).join(""));

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), "mac-install-notice-"));
    writeFileSync(file("log"), "");
    const tool = (name: string, body: string) => {
      writeFileSync(file(name), `#!/bin/bash\n${body}\n`);
      chmodSync(file(name), 0o755);
    };
    tool(
      "ps",
      `printf . >>"${file("looks")}"; while IFS= read -r line; do echo "$line"; done <"${file("processes")}"`,
    );
    tool("sleep", "exec /bin/sleep 0.02");
    tool("open", `echo "open $*" >>"${file("calls")}"`);
    tool(
      "launchctl",
      `echo "launchctl $1 \${2##*/}" >>"${file("calls")}"; cp "${file("restarted")}" "${file("log")}"`,
    );
    // Stays open until it is told to close, and says how it ended.
    tool(
      "osascript",
      `trap 'echo closed >>"${file("calls")}"; exit' TERM; echo "shown \${@: -3:1}" >>"${file("calls")}"; while [ ! -e "${file("dismissed")}" ]; do /bin/sleep 0.02; done; echo dismissed >>"${file("calls")}"`,
    );
  });
  afterEach(async () => {
    // Ends any script still waiting: the slot no longer names it.
    writeFileSync(file("slot"), "none");
    await Promise.all(
      children.splice(0).map((child) => (child.exitCode === null ? once(child, "exit") : null)),
    );
    rmSync(root, { recursive: true, force: true });
  });

  function start(reopen: boolean, limitSeconds = 20): ChildProcess {
    const child = spawn(
      "/bin/bash",
      [
        "-c",
        MAC_INSTALL_NOTICE_SCRIPT,
        "notice",
        LABEL,
        file("log"),
        APP,
        EXECUTABLE,
        reopen ? "1" : "0",
        String(limitSeconds),
        file("slot"),
        "Example",
        "Installing",
        "2",
      ],
      { stdio: "ignore", env: { PATH: `${root}:/usr/bin:/bin` } },
    );
    children.push(child);
    return child;
  }
  async function until(condition: () => boolean): Promise<void> {
    while (!condition()) await Bun.sleep(5);
  }
  const ended = (child: ChildProcess) =>
    child.exitCode === null ? once(child, "exit") : Promise.resolve();

  test("closes and opens the app once the installer has finished", async () => {
    processes(SHIPIT);
    const child = start(true);
    await until(() => calls().includes("shown Example"));
    expect(calls()).not.toContain("open ");
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(child);
    // The stand-in message notes its end by itself, perhaps after the script's.
    await until(() => calls().includes("closed"));
    expect(calls()).toContain(`open ${APP}`);
    expect(existsSync(file("slot"))).toBe(false);
  });

  test("after a normal quit it closes without opening the app", async () => {
    processes(SHIPIT);
    const child = start(false);
    await until(() => calls().includes("shown"));
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(child);
    // The stand-in message notes its end by itself, perhaps after the script's.
    await until(() => calls().includes("closed"));
    expect(calls()).not.toContain("open ");
  });

  test("does not open an app that the installer has already started", async () => {
    processes(SHIPIT);
    const child = start(true);
    await until(() => calls().includes("shown"));
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes(EXECUTABLE);
    await ended(child);
    expect(calls()).not.toContain("open ");
  });

  test("a failed install opens the app, which explains it", async () => {
    writeFileSync(
      file("log"),
      entry("Installation error: Error Domain=NSPOSIXErrorDomain Code=28"),
    );
    processes();
    await ended(start(true));
    expect(calls()).toContain(`open ${APP}`);
    expect(calls()).not.toContain("launchctl");
  });

  test("starts the installer once more when the brief launch made it cancel", async () => {
    writeFileSync(file("restarted"), entry("Installation cancelled: Error Domain=x Code=-9"));
    writeFileSync(file("log"), entry("Installation cancelled: Error Domain=x Code=-9"));
    processes();
    await ended(start(true));
    expect(calls().match(new RegExp(`launchctl kickstart ${LABEL}`, "g"))).toHaveLength(1);
    expect(calls()).toContain(`open ${APP}`);
  });

  test("a newer message replaces an older one", async () => {
    processes(SHIPIT);
    const first = start(false);
    await until(() => calls().includes("shown"));
    const second = start(true);
    await ended(first);
    await until(() => calls().split("shown").length === 3 && calls().includes("closed"));
    expect(calls().match(/closed/g)).toHaveLength(1);
    expect(second.exitCode).toBeNull();
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(second);
    expect(calls().match(/open /g)).toHaveLength(1);
  });

  test("dismissing it keeps the promise to open the app", async () => {
    processes(SHIPIT);
    const child = start(true);
    await until(() => calls().includes("shown"));
    writeFileSync(file("dismissed"), "");
    await until(() => calls().includes("dismissed"));
    await looks(3);
    expect(child.exitCode).toBeNull();
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(child);
    expect(calls()).toContain(`open ${APP}`);
  });

  test("goes away when the app is running again, and when the installer hangs", async () => {
    processes(SHIPIT);
    const back = start(false);
    await until(() => calls().includes("shown"));
    await looks(2);
    processes(SHIPIT, EXECUTABLE);
    await ended(back);
    processes(SHIPIT);
    await ended(start(true, 1));
    expect(calls()).toContain(`open ${APP}`);
  });
});

test("runs detached with system tools and none of the app's environment", () => {
  const unref = mock(() => undefined);
  const spawned = mock((_command: string, _args: string[], _options: object) => ({
    unref,
    once: () => undefined,
  }));
  showMacInstallNotice(
    {
      label: LABEL,
      logPath: "/log",
      appPath: APP,
      executablePath: EXECUTABLE,
      slotPath: "/slot",
      title: "Example",
      message: "Installing",
      reopen: true,
      limitMs: 1_800_000,
    },
    () => undefined,
    spawned,
    { HOME: "/home/example", EXAMPLE_VALUE: "private", ELECTRON_RUN_AS_NODE: "1" },
  );
  const [command, args, options] = spawned.mock.calls[0]!;
  expect(command).toBe("/bin/bash");
  expect(args.slice(3)).toEqual([
    LABEL,
    "/log",
    APP,
    EXECUTABLE,
    "1",
    "1800",
    "/slot",
    "Example",
    "Installing",
    "6",
  ]);
  expect(options).toEqual({
    detached: true,
    stdio: "ignore",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/home/example" },
    cwd: "/",
  });
  expect(unref).toHaveBeenCalled();
});

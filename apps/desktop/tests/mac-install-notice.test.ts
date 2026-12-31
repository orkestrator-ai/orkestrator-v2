import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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
  const userId = process.getuid!();
  const children: ChildProcess[] = [];
  const file = (name: string) => path.join(root, name);
  const calls = () => (existsSync(file("calls")) ? readFileSync(file("calls"), "utf8") : "");
  /** Waits until the script has looked at the processes `count` more times. */
  const looks = async (count: number) => {
    const seen = () => (existsSync(file("looks")) ? readFileSync(file("looks"), "utf8").length : 0);
    const target = seen() + count;
    await until(() => seen() >= target);
  };
  /** In one step, so the script never reads half a time. */
  const setClock = (seconds: number) => {
    writeFileSync(file("next-clock"), String(seconds));
    renameSync(file("next-clock"), file("clock"));
  };
  /** The process list: each entry is this user's and running, unless it says otherwise. */
  const processes = (...entries: (string | { command: string; state?: string; uid?: number })[]) =>
    writeFileSync(
      file("processes"),
      entries
        .map((entry) => (typeof entry === "string" ? { command: entry } : entry))
        .map(({ command, state = "S", uid = userId }) => `  ${uid} ${state}   ${command}\n`)
        .join(""),
    );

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
    // The real time, unless the test sets the clock.
    tool(
      "date",
      `if [ -e "${file("clock")}" ]; then cat "${file("clock")}"; else exec /bin/date "$@"; fi`,
    );
    tool("open", `echo "open $*" >>"${file("calls")}"`);
    tool(
      "launchctl",
      `echo "launchctl $1 \${2##*/}" >>"${file("calls")}"; cp "${file("restarted")}" "${file("log")}"; [ ! -e "${file("restarted-processes")}" ] || cp "${file("restarted-processes")}" "${file("processes")}"`,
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

  function start(
    reopen: boolean,
    { limitSeconds = 20, beginSeconds = 20, slot = file("slot") } = {},
  ): ChildProcess {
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
        slot,
        "Example",
        "Installing",
        "2",
        String(beginSeconds),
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
  });

  test("an installer that is stopped, not gone, counts as gone after a moment", async () => {
    writeFileSync(file("log"), entry("Beginning installation"));
    processes(SHIPIT);
    const child = start(true);
    await looks(3);
    expect(child.exitCode).toBeNull();
    processes({ command: SHIPIT, state: "T" });
    await ended(child);
    expect(calls().match(/open /g)).toHaveLength(1);
  });

  test("another user's copy of the app or its installer changes nothing", async () => {
    const other = userId + 1;
    processes(SHIPIT, { command: EXECUTABLE, uid: other });
    const child = start(true);
    await looks(3);
    processes({ command: SHIPIT, uid: other }, { command: EXECUTABLE, uid: other });
    await ended(child);
    expect(calls().match(/open /g)).toHaveLength(1);
  });

  test("a slot that cannot be written loses neither the message nor the promise", async () => {
    writeFileSync(file("log"), entry("Beginning installation"));
    processes(SHIPIT);
    const child = start(true, { slot: file("missing/slot") });
    await until(() => calls().includes("shown Example"));
    await looks(3);
    expect(child.exitCode).toBeNull();
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(child);
    expect(calls().match(/open /g)).toHaveLength(1);
  });

  test("an older message leaves the slot alone, and losing it does not end a newer one", async () => {
    processes(SHIPIT);
    const older = start(false);
    await until(() => calls().includes("shown"));
    writeFileSync(file("dismissed"), "");
    await ended(older);
    // Whoever wrote last still owns it: the older one does not take it away.
    expect(readFileSync(file("slot"), "utf8")).toBe(`${older.pid}\n`);
    rmSync(file("dismissed"));
    const newer = start(true);
    await until(() => calls().split("shown").length === 3);
    rmSync(file("slot"));
    await looks(3);
    expect(newer.exitCode).toBeNull();
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(newer);
    expect(calls().match(/open /g)).toHaveLength(1);
  });

  test("a Mac that slept has not used up the time to wait", async () => {
    setClock(1000000);
    writeFileSync(file("log"), entry("Beginning installation"));
    processes(SHIPIT);
    const child = start(true);
    await looks(3);
    setClock(1010000);
    await looks(4);
    expect(child.exitCode).toBeNull();
    // Awake, the same time does pass: two steps of ten seconds reach the limit.
    setClock(1010010);
    await looks(3);
    setClock(1010020);
    await ended(child);
    expect(calls()).toContain(`open ${APP}`);
  });

  test("an installer that never begins is given up sooner than one at work", async () => {
    setClock(1000000);
    writeFileSync(file("log"), entry("Detected this as an install request"));
    processes(SHIPIT);
    const child = start(true, { limitSeconds: 100, beginSeconds: 15 });
    await looks(3);
    setClock(1000010);
    await looks(3);
    // It begins, so the shorter wait no longer applies.
    writeFileSync(file("log"), entry("Beginning installation"));
    await looks(2);
    setClock(1000030);
    await looks(3);
    expect(child.exitCode).toBeNull();
    writeFileSync(file("log"), entry("Detected this as an install request"));
    await looks(2);
    setClock(1000050);
    await ended(child);
    expect(calls().match(/open /g)).toHaveLength(1);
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

  test("opens the app only when the installer it started again has finished", async () => {
    // What the restarted installer writes, and that it runs.
    writeFileSync(
      file("restarted"),
      entry("Installation cancelled: Error Domain=x Code=-9") +
        entry("Detected this as an install request") +
        entry("Resuming installation attempt 2"),
    );
    processes(SHIPIT);
    copyFileSync(file("processes"), file("restarted-processes"));
    writeFileSync(file("log"), entry("Installation cancelled: Error Domain=x Code=-9"));
    processes();
    const child = start(true);
    await until(() => calls().includes("launchctl"));
    // Well beyond the time after which an absent installer counts as gone.
    await looks(6);
    expect(child.exitCode).toBeNull();
    expect(calls()).not.toContain("open ");
    writeFileSync(file("log"), entry("Installation completed successfully"));
    processes();
    await ended(child);
    expect(calls().match(/launchctl/g)).toHaveLength(1);
    expect(calls().match(/open /g)).toHaveLength(1);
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
    await ended(start(true, { limitSeconds: 1 }));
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
      beginLimitMs: 300_000,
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
    "300",
  ]);
  expect(options).toEqual({
    detached: true,
    stdio: "ignore",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: "/home/example" },
    cwd: "/",
  });
  expect(unref).toHaveBeenCalled();
});

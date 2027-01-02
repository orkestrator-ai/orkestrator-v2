import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { registerQuitReopenRelaunch } from "../electron/quit-policy";
import { relaunchApplication } from "../electron/relaunch";
import { readRemoteRelaunchMarker } from "../electron/remote-relaunch";
import { restartWhenAsked } from "../electron/remote-restart";

let dataDir: string;
let program: string;
let lock: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "ork-remote-restart-"));
  program = path.join(dataDir, "orkestrator-v2");
  lock = path.join(dataDir, "db.lck");
  await writeFile(program, "#!/bin/sh\n", { mode: 0o755 });
});

afterEach(() => rm(dataDir, { recursive: true, force: true }));

/** The app in a systemd unit; `registers` says whether systemd takes the waiter. */
function harness(options: { pacman: boolean; registers?: () => boolean; staged?: boolean }) {
  const calls: string[] = [];
  const app = { on: () => app, relaunch: () => calls.push("electron-relaunch") };
  const quitReopen = registerQuitReopenRelaunch({
    app: app as never,
    allowRelaunch: true,
    relaunch: () => calls.push("default-relaunch"),
  });
  const relaunch = () =>
    relaunchApplication(
      app,
      {
        platform: "linux",
        env: {},
        pid: 4242,
        argv: [program],
        homeDirectory: dataDir,
        spawn: () => {
          calls.push("waiter-in-unit");
          return { unref: () => undefined, once: () => undefined };
        },
        runSystemdService: () => {
          const registered = options.registers?.() ?? true;
          calls.push(registered ? "registered" : "not-registered");
          return registered;
        },
      },
      program,
      { waitForLock: { path: lock, seconds: 1 }, mustOutliveUnit: true },
    );
  const restart = (jobId: string) =>
    restartWhenAsked({
      jobId,
      version: "2.50.0",
      dataDir,
      pacman: options.pacman ? { program, lock, relaunch } : null,
      restartIntoStaged: async () => options.staged ?? false,
      scheduleRelaunch: (given) => quitReopen.scheduleRelaunch(given),
      notify: () => calls.push("notify"),
      quit: () => calls.push("quit"),
    });
  return { calls, restart };
}

describe("restarting an app that pacman installed", () => {
  test("quits once systemd has the waiter, and marks the next start as unattended", async () => {
    const { calls, restart } = harness({ pacman: true });
    await restart("restart-1");
    expect(calls).toEqual(["registered", "notify", "quit"]);
    expect(readRemoteRelaunchMarker(dataDir)).toMatchObject({
      jobId: "restart-1",
      version: "2.50.0",
    });
  });

  test("stays open when systemd does not take the waiter, and can be asked again", async () => {
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const registers = mock(() => true).mockImplementationOnce(() => false);
      const { calls, restart } = harness({ pacman: true, registers });
      await expect(restart("restart-1")).rejects.toThrow("the app was not closed");
      expect(calls).toEqual(["not-registered"]);
      expect(readRemoteRelaunchMarker(dataDir)).toBeNull();

      await restart("restart-2");
      expect(calls).toEqual(["not-registered", "registered", "notify", "quit"]);
      expect(readRemoteRelaunchMarker(dataDir)?.jobId).toBe("restart-2");
    } finally {
      warn.mockRestore();
    }
  });

  test("stays open while pacman has its lock", async () => {
    await writeFile(lock, "");
    const { calls, restart } = harness({ pacman: true });
    await expect(restart("restart-1")).rejects.toThrow("pacman is changing");
    expect(calls).toEqual([]);
    expect(readRemoteRelaunchMarker(dataDir)).toBeNull();
  });
});

describe("restarting any other app", () => {
  test("uses its own relaunch, or the quit that installs a downloaded update", async () => {
    const plain = harness({ pacman: false });
    await plain.restart("restart-1");
    expect(plain.calls).toEqual(["notify", "default-relaunch", "quit"]);

    const staged = harness({ pacman: false, staged: true });
    await staged.restart("restart-2");
    expect(staged.calls).toEqual(["notify"]);
    expect(readRemoteRelaunchMarker(dataDir)?.jobId).toBe("restart-2");
  });
});

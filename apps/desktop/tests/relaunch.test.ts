import { describe, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  appImageRelaunchEnvironment,
  relaunchApplication,
  type RelaunchContext,
} from "../electron/relaunch";
import { registerQuitReopenRelaunch } from "../electron/quit-policy";
import { showRestartPrompt } from "../electron/restart-prompt";

const MOUNT = "/tmp/.mount_orkestAPAiGd";
const STALE_MOUNT = "/tmp/.mount_orkestJdCeKP";

function context(overrides: Partial<RelaunchContext> = {}) {
  const spawned: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
  const errorListeners: ((error: Error) => void)[] = [];
  const unref = mock(() => undefined);
  const value: RelaunchContext = {
    platform: "linux",
    env: {
      APPIMAGE: "/home/user/AppImages/orkestrator.appimage",
      APPDIR: MOUNT,
      ARGV0: "/home/user/AppImages/orkestrator.appimage",
      OWD: "/home/user/projects",
      HOME: "/home/user",
      LD_LIBRARY_PATH: `${MOUNT}/usr/lib:${STALE_MOUNT}/usr/lib:/opt/lib`,
      PATH: `${MOUNT}/usr/bin:/usr/bin`,
    },
    pid: 4242,
    argv: [`${MOUNT}/orkestrator-v2`, "orkestrator://open"],
    homeDirectory: "/home/user",
    spawn: (command, args, options) => {
      spawned.push({ command, args, options });
      return { unref, once: (_event, listener) => errorListeners.push(listener) };
    },
    ...overrides,
  };
  return { value, spawned, unref, errorListeners };
}

describe("relaunchApplication", () => {
  test("uses Electron's relaunch outside an AppImage", () => {
    const app = { relaunch: mock(() => undefined) };
    const linux = context({ env: { HOME: "/home/user" } });
    relaunchApplication(app, linux.value);
    const mac = context({ platform: "darwin" });
    relaunchApplication(app, mac.value);
    expect(app.relaunch).toHaveBeenCalledTimes(2);
    expect(linux.spawned).toEqual([]);
    expect(mac.spawned).toEqual([]);
  });

  test("restarts an AppImage from its image file once this process exits", () => {
    // app.relaunch() would restart the mounted executable, which the runtime
    // removes when this process exits: the new instance then dies at startup.
    const app = { relaunch: mock(() => undefined) };
    const { value, spawned, unref } = context();
    relaunchApplication(app, value);
    expect(app.relaunch).not.toHaveBeenCalled();
    expect(spawned).toHaveLength(1);
    const [{ command, args, options }] = spawned as [(typeof spawned)[number]];
    expect(command).toBe("/bin/sh");
    expect(args.slice(3)).toEqual([
      "4242",
      "/home/user/AppImages/orkestrator.appimage",
      "orkestrator://open",
    ]);
    expect(options).toMatchObject({ detached: true, stdio: "ignore", cwd: "/home/user" });
    expect(unref).toHaveBeenCalled();
  });

  test("restarts from the installer's destination when the image name changed", () => {
    const { value, spawned } = context();
    const updated = "/home/user/AppImages/Orkestrator 3.0.0.AppImage";
    relaunchApplication({ relaunch: () => undefined }, value, updated);
    expect(spawned[0]!.args.slice(3)).toEqual(["4242", updated, "orkestrator://open"]);
  });

  test("starts the program pacman installed, not an AppImage named in its environment", () => {
    const program = "/opt/OrkestratorV2/orkestrator-v2";
    const app = { relaunch: mock(() => undefined) };
    for (const env of [{ HOME: "/home/user" }, context().value.env]) {
      const { value, spawned } = context({ env, argv: [program, "--flag"] });
      relaunchApplication(app, value, program);
      expect(spawned[0]!.args.slice(3)).toEqual(["4242", program, "--flag"]);
      expect(spawned[0]!.options.env).not.toHaveProperty("APPIMAGE");
    }
    expect(app.relaunch).not.toHaveBeenCalled();
  });

  test("never starts from a working directory inside a mount", () => {
    const { value, spawned } = context();
    value.env.OWD = `${MOUNT}/resources`;
    relaunchApplication({ relaunch: () => undefined }, value);
    expect(spawned[0]!.options.cwd).toBe("/home/user");
  });

  test("registers a separate systemd service with sanitized environment before returning", () => {
    const runSystemdService = mock((_args: string[], _env: NodeJS.ProcessEnv) => true);
    const { value, spawned } = context({ runSystemdService });
    relaunchApplication({ relaunch: () => undefined }, value);
    expect(spawned).toHaveLength(0);
    const [args, env] = runSystemdService.mock.calls[0]!;
    expect(args).toContain("--service-type=exec");
    expect(args).toContain("--working-directory=/home/user");
    expect(args).toContain("--expand-environment=no");
    expect(args).toContain("--setenv=HOME");
    expect(args).not.toContain("--setenv=APPDIR");
    expect(env).toEqual(appImageRelaunchEnvironment(value.env));
    expect(args.slice(-3)).toEqual(["4242", value.env.APPIMAGE!, "orkestrator://open"]);
  });

  test("uses the stable detached waiter if the systemd service cannot be registered", () => {
    const { value, spawned } = context({ runSystemdService: () => false });
    const original = console.warn;
    console.warn = mock(() => undefined);
    try {
      relaunchApplication({ relaunch: () => undefined }, value);
      expect(spawned).toHaveLength(1);
      expect(spawned[0]!.options.cwd).toBe("/home/user");
    } finally {
      console.warn = original;
    }
  });

  test("starts nothing when the restart has to outlive the unit and cannot", () => {
    const app = { relaunch: mock(() => undefined) };
    const { value, spawned } = context({ runSystemdService: () => false });
    const original = console.warn;
    console.warn = mock(() => undefined);
    try {
      expect(() => relaunchApplication(app, value, "/opt/app", { mustOutliveUnit: true })).toThrow(
        "the app was not closed",
      );
    } finally {
      console.warn = original;
    }
    expect(spawned).toEqual([]);
    expect(app.relaunch).not.toHaveBeenCalled();
    // Outside a unit the detached waiter is not in danger.
    const free = context();
    relaunchApplication(app, free.value, "/opt/app", { mustOutliveUnit: true });
    expect(free.spawned).toHaveLength(1);
  });

  test("falls back to Electron's relaunch when the waiter cannot start", () => {
    const app = { relaunch: mock(() => undefined) };
    const { value, errorListeners } = context();
    const logged = mock(() => undefined);
    const original = console.error;
    console.error = logged;
    try {
      relaunchApplication(app, value);
      errorListeners.forEach((listener) => listener(new Error("spawn /bin/sh ENOENT")));
    } finally {
      console.error = original;
    }
    expect(app.relaunch).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalled();
  });

  test("drops every AppImage mount path from the inherited environment", () => {
    const env = appImageRelaunchEnvironment(context().value.env);
    expect(env).toEqual({
      OWD: "/home/user/projects",
      HOME: "/home/user",
      LD_LIBRARY_PATH: "/opt/lib",
      PATH: "/usr/bin",
    });
  });

  test("the waiter launches after exit even when the original working directory was removed", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ork-relaunch-"));
    const watched = Bun.spawn(["sleep", "30"]);
    let waiter: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const owd = path.join(directory, "removed-worktree");
      await mkdir(owd);
      await rm(owd, { recursive: true });
      const marker = path.join(directory, "started");
      const image = path.join(directory, "fake.appimage");
      await writeFile(image, `#!/bin/sh\necho "$@" > "${marker}"\n`, { mode: 0o755 });
      relaunchApplication(
        { relaunch: () => undefined },
        context({
          env: { APPIMAGE: image, OWD: owd, PATH: process.env.PATH },
          pid: watched.pid,
          argv: ["/irrelevant", "--flag"],
          homeDirectory: directory,
          spawn: (command, args, options) => {
            waiter = Bun.spawn([command, ...args], {
              cwd: options.cwd,
              env: options.env,
              stdio: ["ignore", "ignore", "ignore"],
            });
            return { unref: () => undefined, once: () => undefined };
          },
        }).value,
      );
      await Bun.sleep(400);
      expect(await Bun.file(marker).exists()).toBe(false);
      watched.kill();
      await watched.exited;
      await waiter!.exited;
      expect(await readFile(marker, "utf8")).toBe("--flag\n");
    } finally {
      watched.kill();
      waiter?.kill();
      await watched.exited;
      await waiter?.exited;
      await rm(directory, { recursive: true, force: true });
    }
  });

  /** Runs the real waiter for a program under a package manager's lock, until the test ends. */
  async function withLockWaiter(
    seconds: number,
    run: (files: {
      program: string;
      lock: string;
      install(): Promise<void>;
      /** Ends the app that the waiter watches. */
      quit(): Promise<void>;
      /** One entry for every start of the program: whether the lock was still there then. */
      starts(): Promise<string[]>;
      finished(): Promise<unknown>;
    }) => Promise<void>,
  ) {
    const directory = await mkdtemp(path.join(tmpdir(), "ork-relaunch-lock-"));
    const watched = Bun.spawn(["sleep", "30"]);
    const program = path.join(directory, "orkestrator-v2");
    const lock = path.join(directory, "db.lck");
    const started = path.join(directory, "started");
    const install = () =>
      writeFile(
        program,
        `#!/bin/sh\nif [ -e "${lock}" ]; then echo "$@ locked" >> "${started}"; else echo "$@ free" >> "${started}"; fi\n`,
        { mode: 0o755 },
      );
    let waiter: ReturnType<typeof Bun.spawn> | undefined;
    try {
      await install();
      const { value } = context({
        env: { PATH: process.env.PATH },
        pid: watched.pid,
        argv: ["/irrelevant", "--flag"],
        homeDirectory: directory,
        spawn: (command, args, options) => {
          waiter = Bun.spawn([command, ...args], {
            cwd: options.cwd,
            env: options.env,
            stdio: ["ignore", "ignore", "ignore"],
          });
          return { unref: () => undefined, once: () => undefined };
        },
      });
      relaunchApplication({ relaunch: () => undefined }, value, program, {
        waitForLock: { path: lock, seconds },
      });
      await run({
        program,
        lock,
        install,
        quit: async () => {
          watched.kill();
          await watched.exited;
        },
        starts: async () =>
          (await Bun.file(started).exists())
            ? (await readFile(started, "utf8")).split("\n").filter(Boolean)
            : [],
        finished: () => waiter!.exited,
      });
    } finally {
      watched.kill();
      waiter?.kill();
      await watched.exited;
      await waiter?.exited;
      await rm(directory, { recursive: true, force: true });
    }
  }

  test(
    "the waiter starts a program that is replaced during the quit once, after the lock has gone",
    () =>
      withLockWaiter(60, async ({ program, lock, install, quit, starts, finished }) => {
        await writeFile(lock, "");
        await rm(program);
        await quit();
        await Bun.sleep(600);
        // Back, but perhaps not complete while the lock is there.
        await install();
        await Bun.sleep(1_200);
        await rm(lock);
        await finished();
        // Started once, and only after the lock had gone.
        expect(await starts()).toEqual(["--flag free"]);
      }),
    30_000,
  );

  test(
    "the waiter does not wait forever for a lock that was left behind",
    () =>
      withLockWaiter(1, async ({ lock, quit, starts, finished }) => {
        await writeFile(lock, "");
        await quit();
        await finished();
        expect(await starts()).toEqual(["--flag locked"]);
      }),
    30_000,
  );

  test("the waiter scripts are valid POSIX sh", () => {
    for (const options of [{}, { waitForLock: { path: "/lock", seconds: 1 } }]) {
      const { value, spawned } = context();
      relaunchApplication({ relaunch: () => undefined }, value, "/opt/app", options);
      expect(spawnSync("/bin/sh", ["-n", "-c", spawned[0]!.args[1]!]).status).toBe(0);
    }
  });
});

describe("registerQuitReopenRelaunch", () => {
  test("schedules the injected relaunch instead of app.relaunch", () => {
    const app = { on: () => app, relaunch: mock(() => undefined) };
    const relaunch = mock(() => undefined);
    const guard = registerQuitReopenRelaunch({
      app: app as never,
      allowRelaunch: true,
      relaunch,
    });
    guard.scheduleRelaunch();
    guard.scheduleRelaunch();
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(app.relaunch).not.toHaveBeenCalled();
  });
});

describe("showRestartPrompt", () => {
  const prompt = (response: number | Error) => {
    const restart = mock(() => undefined);
    const showMessageBox = mock((options: Electron.MessageBoxOptions) => {
      void options;
      return response instanceof Error
        ? Promise.reject(response)
        : Promise.resolve({ response, checkboxChecked: false });
    });
    return { restart, showMessageBox };
  };

  test("restarts only when Restart is chosen", async () => {
    const chosen = prompt(0);
    await showRestartPrompt({ title: "Backend stopped", detail: "exited", ...chosen });
    expect(chosen.restart).toHaveBeenCalledTimes(1);
    expect(chosen.showMessageBox.mock.calls[0]![0]).toMatchObject({
      type: "error",
      title: "Backend stopped",
      detail: "exited",
      buttons: ["Restart", "Close"],
      cancelId: 1,
    });

    const closed = prompt(1);
    await showRestartPrompt({ title: "Backend stopped", detail: "exited", ...closed });
    expect(closed.restart).not.toHaveBeenCalled();
  });

  test("a dialog failure is logged, never thrown", async () => {
    const failing = prompt(new Error("no display"));
    const original = console.error;
    const logged = mock(() => undefined);
    console.error = logged;
    try {
      await showRestartPrompt({ title: "Backend stopped", detail: "exited", ...failing });
    } finally {
      console.error = original;
    }
    expect(failing.restart).not.toHaveBeenCalled();
    expect(logged).toHaveBeenCalled();
  });
});

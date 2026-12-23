import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { captureLogs, type LogCapture } from "@orkestrator/protocol/testing/log-capture";
import {
  createDesktopKeepAwake,
  KEEP_AWAKE_FILE,
  KeepAwake,
  linuxHasSleepService,
  type KeepAwakeOptions,
} from "../electron/keep-awake";

const dirs: string[] = [];
let logs: LogCapture | undefined;
afterEach(() => {
  logs?.restore();
  logs = undefined;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "ork-keep-awake-"));
  dirs.push(dir);
  return dir;
}

/** Electron's blocker: ids count from 0, and a refusal leaves the id unstarted. */
function fakeBlocker() {
  const held = new Set<number>();
  const types: string[] = [];
  let next = 0;
  return {
    held,
    types,
    refuse: false,
    start(type: string) {
      types.push(type);
      const id = next++;
      if (!this.refuse) held.add(id);
      return id;
    },
    stop: (id: number) => held.delete(id),
    isStarted: (id: number) => held.has(id),
  };
}

function harness(dir = dataDir(), options: Partial<KeepAwakeOptions> = {}) {
  const blocker = fakeBlocker();
  const told: boolean[] = [];
  const keepAwake = new KeepAwake({
    dataDir: dir,
    powerSaveBlocker: blocker,
    broadcast: (enabled) => told.push(enabled),
    ...options,
  });
  const saved = () => JSON.parse(readFileSync(path.join(dir, KEEP_AWAKE_FILE), "utf8")).enabled;
  return { dir, blocker, told, keepAwake, saved };
}

describe("the keep-awake switch", () => {
  test("is off until switched on, then blocks system sleep but not the screen's", async () => {
    const { blocker, told, keepAwake, saved } = harness();
    await keepAwake.restore();
    expect(await keepAwake.get()).toEqual({ enabled: false });
    expect(blocker.types).toEqual([]);

    expect(await keepAwake.set(true)).toEqual({ enabled: true });
    expect(blocker.types).toEqual(["prevent-app-suspension"]);
    expect(blocker.held.size).toBe(1);
    expect(saved()).toBe(true);

    expect(await keepAwake.set(false)).toEqual({ enabled: false });
    expect(blocker.held.size).toBe(0);
    expect(saved()).toBe(false);
    expect(told).toEqual([true, false]);
  });

  test("two windows switching it on at once hold one blocker, and one off releases it", async () => {
    const { blocker, told, keepAwake } = harness();
    await Promise.all([keepAwake.set(true), keepAwake.set(true)]);
    expect(blocker.types).toHaveLength(1);
    expect(told).toEqual([true]);
    await keepAwake.set(false);
    expect(blocker.held.size).toBe(0);
  });

  test("quitting releases it and the next start turns it on again", async () => {
    const first = harness();
    await first.keepAwake.set(true);
    first.keepAwake.dispose();
    expect(first.blocker.held.size).toBe(0);
    expect(first.saved()).toBe(true);
    // A window that asks while the app quits cannot take it again.
    expect(await first.keepAwake.set(true)).toEqual({ enabled: false, failure: "refused" });
    expect(first.blocker.held.size).toBe(0);
    expect(first.saved()).toBe(true);

    const second = harness(first.dir);
    // A window may ask before the restore is done; it still hears the result.
    const restored = second.keepAwake.restore();
    expect(await second.keepAwake.get()).toEqual({ enabled: true });
    await restored;
    expect(second.blocker.held.size).toBe(1);
  });

  test("a refusal leaves it off, says so and is not remembered as on", async () => {
    logs = captureLogs();
    const { blocker, told, keepAwake, dir } = harness();
    blocker.refuse = true;
    expect(await keepAwake.set(true)).toEqual({ enabled: false, failure: "refused" });
    const throwing = harness(dir, {
      powerSaveBlocker: {
        ...blocker,
        start: () => {
          throw new Error("no");
        },
      },
    });
    expect(await throwing.keepAwake.set(true)).toEqual({ enabled: false, failure: "refused" });
    expect(told).toEqual([]);
    const next = harness(dir);
    await next.keepAwake.restore();
    expect(await next.keepAwake.get()).toEqual({ enabled: false });
  });

  test("a desktop with no service to ask, or an unknown one, is a refusal Electron never sees", async () => {
    logs = captureLogs();
    const none = harness(undefined, { hasSleepService: async () => false });
    expect(await none.keepAwake.set(true)).toEqual({ enabled: false, failure: "no-service" });
    expect(none.blocker.types).toEqual([]);
    // Electron would report this blocker as started although nothing took it.
    const unknown = harness(undefined, { hasSleepService: async () => null });
    expect(await unknown.keepAwake.set(true)).toEqual({
      enabled: false,
      failure: "unknown-service",
    });
    expect(unknown.blocker.types).toEqual([]);
    expect(unknown.told).toEqual([]);
    expect(existsSync(path.join(unknown.dir, KEEP_AWAKE_FILE))).toBe(false);
  });

  test("quitting while the service check runs takes, tells and saves nothing", async () => {
    const check = Promise.withResolvers<boolean>();
    const asked = Promise.withResolvers<void>();
    const { blocker, told, keepAwake, dir } = harness(undefined, {
      hasSleepService: () => {
        asked.resolve();
        return check.promise;
      },
    });
    const answer = keepAwake.set(true);
    await asked.promise;
    keepAwake.dispose();
    check.resolve(true);
    expect(await answer).toEqual({ enabled: false, failure: "refused" });
    expect(blocker.types).toEqual([]);
    expect(told).toEqual([]);
    expect(existsSync(path.join(dir, KEEP_AWAKE_FILE))).toBe(false);
  });

  test("a failed restore is reported once and tried again at the next start", async () => {
    logs = captureLogs();
    const first = harness();
    await first.keepAwake.set(true);
    const second = harness(first.dir, { hasSleepService: async () => false });
    await second.keepAwake.restore();
    expect(await second.keepAwake.get()).toEqual({ enabled: false, failure: "no-service" });
    expect(await second.keepAwake.get()).toEqual({ enabled: false });
    expect(second.saved()).toBe(true);
    const third = harness(first.dir);
    await third.keepAwake.restore();
    expect(await third.keepAwake.get()).toEqual({ enabled: true });
  });

  test("an unreadable choice is off, and one that cannot be saved applies now and says so", async () => {
    logs = captureLogs();
    const damaged = harness();
    writeFileSync(path.join(damaged.dir, KEEP_AWAKE_FILE), "{");
    await damaged.keepAwake.restore();
    expect(await damaged.keepAwake.get()).toEqual({ enabled: false });

    const blocked = harness();
    mkdirSync(path.join(blocked.dir, KEEP_AWAKE_FILE));
    expect(await blocked.keepAwake.set(true)).toEqual({ enabled: true, unsaved: true });
    expect(blocked.blocker.held.size).toBe(1);
    expect(blocked.told).toEqual([true]);
    // The next start finds nothing saved, which is off as well.
    expect(await blocked.keepAwake.set(false)).toEqual({ enabled: false });
  });

  test("switching off without being able to save it warns that the next start is on", async () => {
    logs = captureLogs();
    const { dir, blocker, told, keepAwake, saved } = harness();
    await keepAwake.set(true);
    // The write goes to a temporary file first; a directory there makes it fail.
    const temporary = path.join(dir, `${KEEP_AWAKE_FILE}.${process.pid}.tmp`);
    mkdirSync(temporary);
    expect(await keepAwake.set(false)).toEqual({ enabled: false, unsaved: true });
    expect(blocker.held.size).toBe(0);
    expect(told).toEqual([true, false]);
    expect(saved()).toBe(true);
    // Asking again saves it once it can.
    rmSync(temporary, { recursive: true });
    expect(await keepAwake.set(false)).toEqual({ enabled: false });
    expect(saved()).toBe(false);
  });

  test("anything but on or off is refused", async () => {
    const { blocker, keepAwake } = harness();
    await expect(keepAwake.set("yes")).rejects.toThrow("on or off");
    expect(blocker.types).toEqual([]);
  });
});

test("the app's switch tells every open window and lets go as the app quits", async () => {
  const dir = dataDir();
  const blocker = fakeBlocker();
  const sent: unknown[][] = [];
  const window = (id: number, destroyed = false) =>
    ({
      isDestroyed: () => destroyed,
      webContents: { send: (...args: unknown[]) => sent.push([id, ...args]) },
    }) as unknown as Electron.BrowserWindow;
  let quit: (() => void) | undefined;
  const keepAwake = createDesktopKeepAwake({
    app: {
      getPath: () => dir,
      on: (event: string, listener: () => void) => {
        if (event === "will-quit") quit = listener;
      },
    } as never,
    powerSaveBlocker: blocker,
    windows: () => [window(1), window(2), window(3, true)],
    platform: "darwin",
  });
  await keepAwake.set(true);
  expect(sent).toEqual([
    [1, "orkestrator:keep-awake:changed", true],
    [2, "orkestrator:keep-awake:changed", true],
  ]);
  quit?.();
  expect(blocker.held.size).toBe(0);
});

test("only Linux asks for a session service, and lights nothing without one", async () => {
  logs = captureLogs();
  const start = async (platform: NodeJS.Platform, answer: string) => {
    const blocker = fakeBlocker();
    const commands: string[] = [];
    const keepAwake = createDesktopKeepAwake({
      app: { getPath: dataDir, on: () => undefined } as never,
      powerSaveBlocker: blocker,
      windows: () => [],
      platform,
      run: async (command) => {
        commands.push(command);
        return answer;
      },
    });
    return { state: await keepAwake.set(true), held: blocker.held.size, asked: commands.length };
  };
  expect(await start("linux", "b false\n")).toEqual({
    state: { enabled: false, failure: "no-service" },
    held: 0,
    asked: 2,
  });
  expect(await start("linux", "b true\n")).toEqual({
    state: { enabled: true },
    held: 1,
    asked: 2,
  });
  for (const platform of ["darwin", "win32"] as const)
    expect(await start(platform, "b false\n")).toEqual({
      state: { enabled: true },
      held: 1,
      asked: 0,
    });
});

describe("Linux services that take the request", () => {
  /** busctl's answer per service; dbus-send is missing unless `fallback` answers. */
  const answering =
    (answers: Record<string, string | Error>, fallback: Record<string, string> = {}) =>
    async (command: string, args: string[]) => {
      const service = args.at(-1)!.replace("string:", "");
      const answer =
        command === "busctl" ? answers[service] : (fallback[service] ?? new Error("ENOENT"));
      if (answer === undefined || answer instanceof Error) throw answer;
      return answer;
    };
  const gnome = "org.gnome.SessionManager";
  const other = "org.freedesktop.PowerManagement";
  test.each([
    [{ [gnome]: "b true\n", [other]: "b false\n" }, true],
    [{ [gnome]: "b false\n", [other]: "b true\n" }, true],
    [{ [gnome]: "b false\n", [other]: "b false\n" }, false],
    [{ [gnome]: "b false\n", [other]: new Error("timed out") }, null],
    [{ [gnome]: new Error("ENOENT"), [other]: new Error("ENOENT") }, null],
  ])("case %#", async (answers, expected) => {
    expect(await linuxHasSleepService(answering(answers))).toBe(expected);
  });

  test.each([
    [{ [gnome]: "   boolean false\n", [other]: "   boolean true\n" }, true],
    [{ [gnome]: "   boolean false\n", [other]: "   boolean false\n" }, false],
    [{ [gnome]: "   boolean false\n" }, null],
    [{ [gnome]: "nonsense", [other]: "" }, null],
  ])("without busctl, dbus-send answers: case %#", async (fallback, expected) => {
    const missing = { [gnome]: new Error("ENOENT"), [other]: new Error("ENOENT") };
    expect(await linuxHasSleepService(answering(missing, fallback))).toBe(expected);
  });
});

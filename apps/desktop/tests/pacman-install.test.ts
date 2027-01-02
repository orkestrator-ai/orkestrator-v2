import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { isAutoUpdateSupported } from "../electron/auto-update";
import { assertPacmanAppCanStart, pacmanExecutable } from "../electron/pacman-install";

let root: string;
let app: Parameters<typeof pacmanExecutable>[0];

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "ork-pacman-install-"));
  const resourcesPath = path.join(root, "opt", "OrkestratorV2", "resources");
  await mkdir(resourcesPath, { recursive: true });
  // What a release's pacman package carries.
  await writeFile(path.join(resourcesPath, "package-type"), "pacman");
  await writeFile(path.join(resourcesPath, "app-update.yml"), "provider: github\n");
  const execPath = path.join(root, "opt", "OrkestratorV2", "orkestrator-v2");
  await writeFile(execPath, "#!/bin/sh\n", { mode: 0o755 });
  app = {
    isPackaged: true,
    runtimeFlavor: "production",
    platform: "linux",
    env: {},
    resourcesPath,
    execPath,
  };
});

afterEach(() => rm(root, { recursive: true, force: true }));

describe("an app that pacman installed", () => {
  test("names its own program, and leaves updates to pacman", () => {
    expect(pacmanExecutable(app)).toBe(app.execPath);
    expect(isAutoUpdateSupported({ ...app, packageManaged: true })).toBe(false);
  });

  test("is not taken for the AppImage whose environment it inherited", () => {
    const env = { APPIMAGE: "/home/user/Other.AppImage", APPDIR: "/tmp/.mount_OtherAbC" };
    expect(pacmanExecutable({ ...app, env })).toBe(app.execPath);
    expect(isAutoUpdateSupported({ ...app, env, packageManaged: true })).toBe(false);
  });

  test("is no AppImage, development run, test profile or other package", async () => {
    const appDir = path.join(root, "opt", "OrkestratorV2");
    expect(pacmanExecutable({ ...app, env: { APPDIR: appDir } })).toBeNull();
    expect(pacmanExecutable({ ...app, isPackaged: false })).toBeNull();
    expect(pacmanExecutable({ ...app, runtimeFlavor: "agent-test" })).toBeNull();
    expect(pacmanExecutable({ ...app, platform: "darwin" })).toBeNull();
    await writeFile(path.join(app.resourcesPath, "package-type"), "deb");
    expect(pacmanExecutable(app)).toBeNull();
    // An unpacked folder carries no such file.
    await rm(path.join(app.resourcesPath, "package-type"));
    expect(pacmanExecutable(app)).toBeNull();
  });
});

describe("assertPacmanAppCanStart", () => {
  test("refuses while pacman changes packages, and without a program to start", async () => {
    const lock = path.join(root, "db.lck");
    expect(() => assertPacmanAppCanStart(app.execPath, lock)).not.toThrow();
    await writeFile(lock, "");
    expect(() => assertPacmanAppCanStart(app.execPath, lock)).toThrow("pacman is changing");
    // An interrupted pacman leaves its lock for good, and waiting for it is no use.
    expect(() => assertPacmanAppCanStart(app.execPath, lock)).toThrow(`remove ${lock} on`);
    await rm(lock);
    await chmod(app.execPath, 0o644);
    expect(() => assertPacmanAppCanStart(app.execPath, lock)).toThrow("no longer where pacman");
    await rm(app.execPath);
    expect(() => assertPacmanAppCanStart(app.execPath, lock)).toThrow("no longer where pacman");
  });
});

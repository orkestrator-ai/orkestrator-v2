import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseRuntimeStatusManifest } from "../../electron/runtime-profile.js";
import { recordedProcess } from "./lifecycle.js";
import { processMatches } from "./profile-io.js";
import {
  checkoutIsGone,
  onStopSignals,
  parseProfileOwner,
  profileOwner,
  watchProfileOwnership,
} from "./profile-ownership.js";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "profile-ownership-"));
  cleanups.push(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

/** A hang watchdog, not an assertion. */
async function until(condition: () => unknown, what: string): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (!(await condition())) {
    if (performance.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await Bun.sleep(20);
  }
}

/** A process in its own group, as the launcher starts Electron and Vite. */
function startDetached(): number {
  const child = spawn("sleep", ["60"], { detached: true, stdio: "ignore" });
  cleanups.push(() => child.kill("SIGKILL"));
  return child.pid!;
}

describe("the owner record", () => {
  test("names this process exactly and survives the environment", () => {
    const owner = parseProfileOwner(JSON.stringify(profileOwner()))!;
    expect(owner.pid).toBe(process.pid);
    expect(processMatches(owner.pid, owner.startTime, owner.identity)).toBe(true);
  });

  test.each([undefined, "", "nonsense", "null", "{}", '{"pid":0,"startTime":1}', '{"pid":12}'])(
    "%p names nobody",
    (value) => expect(parseProfileOwner(value)).toBeNull(),
  );
});

describe("watching the owner and the checkout", () => {
  async function checkout(): Promise<string> {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "mise.toml"), "");
    return root;
  }
  function watch(owner: ReturnType<typeof profileOwner> | null, root: string) {
    const reasons: string[] = [];
    const stop = watchProfileOwnership({
      owner,
      checkout: root,
      intervalMs: 10,
      onLost: (reason) => reasons.push(reason),
    });
    cleanups.push(stop);
    return { reasons, stop };
  }

  test("a live owner and checkout are left alone", async () => {
    const { reasons } = watch(profileOwner(), await checkout());
    await Bun.sleep(100);
    expect(reasons).toEqual([]);
  });

  test("an owner that exits is reported once", async () => {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => child.kill("SIGKILL"));
    const { reasons } = watch(profileOwner(child.pid!), await checkout());
    child.kill("SIGKILL");
    await until(() => reasons.length > 0, "the exit is reported");
    await Bun.sleep(50);
    expect(reasons).toEqual(["The runner that started the profile has exited"]);
  });

  test("a deleted checkout is reported, also when something creates its folder again", async () => {
    const root = await checkout();
    const { reasons } = watch(null, root);
    await rm(path.join(root, "mise.toml"));
    expect(existsSync(root)).toBe(true);
    expect(checkoutIsGone(root)).toBe(true);
    await until(() => reasons.length > 0, "the deletion is reported");
    expect(reasons).toEqual(["The profile's checkout was deleted"]);
  });

  test("nothing is reported once the watch has stopped", async () => {
    const root = await checkout();
    const { reasons, stop } = watch(null, root);
    stop();
    await rm(path.join(root, "mise.toml"));
    await Bun.sleep(60);
    expect(reasons).toEqual([]);
  });
});

test("a launcher still finishes its stop when the signal arrives twice", async () => {
  // `mise run` forwards the SIGTERM that its whole group already received.
  const target = new EventEmitter();
  const seen: string[] = [];
  const dispose = onStopSignals((signal) => seen.push(signal), target as unknown as NodeJS.Process);
  for (const signal of ["SIGTERM", "SIGTERM", "SIGINT"]) expect(target.emit(signal)).toBe(true);
  expect(seen).toEqual(["SIGTERM", "SIGTERM", "SIGINT"]);
  dispose();
  expect(target.emit("SIGTERM")).toBe(false);
});

describe("the guardian", () => {
  /** A launcher that starts the guardian for `statusPath` and then only waits. */
  async function startLauncher(directory: string, statusPath: string) {
    const script = path.join(directory, "launcher.ts");
    await writeFile(
      script,
      `import { profileOwner, startProfileGuardian } from ${JSON.stringify(path.join(import.meta.dir, "profile-ownership.ts"))};
await Bun.stdin.text();
const dismiss = startProfileGuardian(${JSON.stringify(statusPath)}, profileOwner());
process.on("SIGTERM", dismiss);
console.log("guarded");
setInterval(() => {}, 1000);
`,
    );
    const launcher = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"] });
    cleanups.push(() => launcher.kill("SIGKILL"));
    const guarded = new Promise<void>((resolve) => launcher.stdout!.once("data", () => resolve()));
    return { launcher, guard: () => (launcher.stdin!.end(), guarded) };
  }

  /** A manifest of these processes, checked as the guardian will: it ignores one it cannot parse. */
  function statusFor(
    statusPath: string,
    pids: Record<"launcher" | "vite" | "electron" | "backend", number>,
  ): string {
    let recorded = { pids: {}, processStartTimes: {} } as ReturnType<typeof recordedProcess>;
    for (const name of ["launcher", "vite", "electron", "backend"] as const)
      recorded = recordedProcess(recorded, name, pids[name]);
    return JSON.stringify(
      parseRuntimeStatusManifest({
        version: 1,
        profile: "guarded",
        status: "ready",
        statusPath,
        ...recorded,
      }),
    );
  }

  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  test("stops Electron, the backend and Vite when their launcher is killed", async () => {
    const directory = await temporaryDirectory();
    const statusPath = path.join(directory, "status.json");
    const { launcher, guard } = await startLauncher(directory, statusPath);
    const children = { vite: startDetached(), electron: startDetached(), backend: startDetached() };
    await writeFile(statusPath, statusFor(statusPath, { launcher: launcher.pid!, ...children }));
    await guard();
    expect(Object.values(children).map(alive)).toEqual([true, true, true]);
    launcher.kill("SIGKILL");
    await until(() => !Object.values(children).some(alive), "the profile's processes end");
    const status = async () => JSON.parse(await readFile(statusPath, "utf8")) as { status: string };
    await until(async () => (await status()).status === "failed", "the status says so");
    expect(await status()).toMatchObject({
      error: "The profile's launcher ended without stopping it",
    });
  });

  test("leaves a profile alone that another launcher has started since", async () => {
    const directory = await temporaryDirectory();
    const statusPath = path.join(directory, "status.json");
    const { launcher, guard } = await startLauncher(directory, statusPath);
    const newer = { vite: startDetached(), electron: startDetached(), backend: startDetached() };
    const contents = statusFor(statusPath, { launcher: process.pid, ...newer });
    await writeFile(statusPath, contents);
    await guard();
    launcher.kill("SIGKILL");
    await Bun.sleep(1_500);
    expect(Object.values(newer).map(alive)).toEqual([true, true, true]);
    expect(await readFile(statusPath, "utf8")).toBe(contents);
  });
});

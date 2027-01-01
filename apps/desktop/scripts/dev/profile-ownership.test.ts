import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import { parseRuntimeStatusManifest } from "../../electron/runtime-profile.js";
import type { RuntimeStatusManifest } from "../../electron/runtime-profile.js";
import { recordedProcess } from "./lifecycle.js";
import { processMatches } from "./profile-io.js";
import {
  checkoutIsGone,
  onStopSignals,
  OWNERSHIP_POLL_MS,
  parseProfileOwner,
  profileOwner,
  spawnUntilRecorded,
  startRecorded,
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

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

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

describe("whether the checkout is gone", () => {
  test("a missing folder and one with only test output are gone", async () => {
    const root = path.join(await temporaryDirectory(), "checkout");
    expect(checkoutIsGone(root)).toBe(true);
    await mkdir(path.join(root, "output", "agent-testing"), { recursive: true });
    expect(checkoutIsGone(root)).toBe(true);
  });

  test.each([".git", "mise.toml"])("a folder with %s is a checkout", async (marker) => {
    const root = await temporaryDirectory();
    await mkdir(path.join(root, "output"));
    await writeFile(path.join(root, marker), "");
    expect(checkoutIsGone(root)).toBe(false);
  });

  test("a folder an unmounted disk can leave, empty or with a stray file, is not gone", async () => {
    const root = await temporaryDirectory();
    expect(checkoutIsGone(root)).toBe(false);
    await writeFile(path.join(root, ".DS_Store"), "");
    expect(checkoutIsGone(root)).toBe(false);
    // Some other program's output is no proof either.
    await mkdir(path.join(root, "output"));
    expect(checkoutIsGone(root)).toBe(false);
  });

  // Root reads every folder, whatever its mode.
  test.skipIf(process.getuid?.() === 0).each([
    ["a folder that cannot be read", "."],
    ["a folder below one that cannot be searched", "checkout"],
  ])("%s is not gone", async (_what, checkout) => {
    const locked = await temporaryDirectory();
    const root = path.join(locked, checkout);
    await mkdir(path.join(root, "output", "agent-testing"), { recursive: true });
    await chmod(locked, 0o000);
    try {
      expect(checkoutIsGone(root)).toBe(false);
    } finally {
      await chmod(locked, 0o700);
    }
  });
});

describe("watching the owner and the checkout", () => {
  async function checkout(): Promise<string> {
    const root = await temporaryDirectory();
    await writeFile(path.join(root, "mise.toml"), "");
    return root;
  }
  function watch(owner: ReturnType<typeof profileOwner> | null, root: string) {
    const reasons: string[] = [];
    const clock = new ManualClock();
    const stop = watchProfileOwnership({
      owner,
      checkout: root,
      timers: clock,
      onLost: (reason) => reasons.push(reason),
    });
    cleanups.push(stop);
    return { reasons, stop, clock, poll: (times = 1) => clock.advance(OWNERSHIP_POLL_MS * times) };
  }

  test("a live owner and checkout are left alone", async () => {
    const { reasons, poll } = watch(profileOwner(), await checkout());
    expect(poll(10)).toBe(10);
    expect(reasons).toEqual([]);
  });

  test("an owner that exits is reported once", async () => {
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    cleanups.push(() => child.kill("SIGKILL"));
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const { reasons, poll, clock } = watch(profileOwner(child.pid!), await checkout());
    child.kill("SIGKILL");
    await exited;
    poll();
    // One miss may be an unreadable answer.
    expect(reasons).toEqual([]);
    poll(10);
    expect(reasons).toEqual(["The runner that started the profile has exited"]);
    expect(clock.pendingCount()).toBe(0);
  });

  test("an owner that exited is reported before its parent reaps it", async () => {
    // The shell becomes a `sleep` that never waits for the child it started.
    const parent = spawn("/bin/sh", ["-c", "sleep 60 >/dev/null & echo $!; exec sleep 60"], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    cleanups.push(() => parent.kill("SIGKILL"));
    const pid = Number(
      await new Promise<string>((resolve) =>
        parent.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8"))),
      ),
    );
    const { reasons, poll } = watch(profileOwner(pid), await checkout());
    process.kill(pid, "SIGKILL");
    await until(() => {
      poll();
      return reasons.length > 0;
    }, "the exit is reported");
    expect(alive(pid)).toBe(true);
    expect(reasons).toEqual(["The runner that started the profile has exited"]);
  });

  test("a deleted checkout is reported, also when something creates its folder again", async () => {
    const root = await checkout();
    const { reasons, poll } = watch(null, root);
    await rm(root, { recursive: true });
    await mkdir(path.join(root, "output", "agent-testing"), { recursive: true });
    expect(existsSync(root)).toBe(true);
    poll(2);
    expect(reasons).toEqual(["The profile's checkout was deleted"]);
  });

  test("nothing is reported once the watch has stopped", async () => {
    const root = await checkout();
    const { reasons, stop, poll, clock } = watch(null, root);
    await rm(root, { recursive: true });
    poll();
    stop();
    expect(clock.pendingCount()).toBe(0);
    poll(10);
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

describe("a child that waits until it is recorded", () => {
  test("keeps its PID, and then runs its command with the given arguments", async () => {
    const child = spawnUntilRecorded("/bin/sh", ["-c", 'echo "$$ $1"; exit 3', "sh", "a  b"], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    cleanups.push(() => child.kill("SIGKILL"));
    let output = "";
    child.stdout!.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    // The same shell without the gate, started later, has run to its end by now.
    const ungated = spawn("/bin/sh", ["-c", "echo ran"], { stdio: ["ignore", "pipe", "pipe"] });
    await new Promise((resolve) => ungated.once("close", resolve));
    expect(output).toBe("");
    startRecorded(child);
    expect(await closed).toBe(3);
    expect(output).toBe(`${child.pid} a  b\n`);
  });

  test("ends without running when its launcher is killed before recording it", async () => {
    const directory = await temporaryDirectory();
    const ran = path.join(directory, "ran");
    const script = path.join(directory, "launcher.ts");
    // A launcher whose status write never finishes.
    await writeFile(
      script,
      `import { spawnUntilRecorded } from ${JSON.stringify(path.join(import.meta.dir, "profile-ownership.ts"))};
const child = spawnUntilRecorded("touch", [${JSON.stringify(ran)}], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
console.log(child.pid);
setInterval(() => {}, 1000);
`,
    );
    const launcher = spawn(process.execPath, [script], { stdio: ["ignore", "pipe", "inherit"] });
    cleanups.push(() => launcher.kill("SIGKILL"));
    const pid = Number(
      await new Promise<string>((resolve) =>
        launcher.stdout!.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8"))),
      ),
    );
    const child = profileOwner(pid);
    const waiting = () => processMatches(child.pid, child.startTime, child.identity);
    expect(waiting()).toBe(true);
    launcher.kill("SIGKILL");
    await until(() => !waiting(), "the unrecorded child ends");
    expect(existsSync(ran)).toBe(false);
  });
});

describe("the guardian", () => {
  /**
   * A launcher that starts the guardian with the owner record it is sent, lets
   * it go when its input ends, and exits with code 7 once `finish` exists.
   */
  async function startLauncher(directory: string, statusPath: string) {
    const script = path.join(directory, "launcher.ts");
    const finish = path.join(directory, "finish");
    await writeFile(
      script,
      `import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { startProfileGuardian } from ${JSON.stringify(path.join(import.meta.dir, "profile-ownership.ts"))};
setInterval(() => { if (existsSync(${JSON.stringify(finish)})) process.exit(7); }, 20);
let dismiss;
for await (const line of createInterface({ input: process.stdin })) {
  dismiss = startProfileGuardian(${JSON.stringify(statusPath)}, JSON.parse(line));
  console.log("guarded");
}
dismiss?.();
`,
    );
    const launcher = spawn(process.execPath, [script], { stdio: ["pipe", "pipe", "inherit"] });
    cleanups.push(() => launcher.kill("SIGKILL"));
    const guarded = new Promise<void>((resolve) => launcher.stdout!.once("data", () => resolve()));
    return {
      launcher,
      finish: () => writeFile(finish, ""),
      guard: (record: ReturnType<typeof profileOwner>) => {
        launcher.stdin!.write(`${JSON.stringify(record)}\n`);
        return guarded;
      },
    };
  }

  /** The guardian a launcher has started: its only child. */
  function guardianOf(launcherPid: number): ReturnType<typeof profileOwner> {
    const { stdout } = spawnSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" });
    const children = stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number))
      .filter(([, parent]) => parent === launcherPid);
    expect(children).toHaveLength(1);
    return profileOwner(children[0]![0]!);
  }

  /** A manifest of these processes, checked as the guardian will: it ignores one it cannot parse. */
  function statusFor(
    statusPath: string,
    pids: Record<"launcher" | "vite" | "electron" | "backend", number>,
  ): RuntimeStatusManifest {
    let recorded = { pids: {}, processStartTimes: {} } as ReturnType<typeof recordedProcess>;
    for (const name of ["launcher", "vite", "electron", "backend"] as const)
      recorded = recordedProcess(recorded, name, pids[name]);
    return parseRuntimeStatusManifest({
      version: 1,
      profile: "guarded",
      status: "ready",
      statusPath,
      ...recorded,
    })!;
  }

  /** The launcher's record of itself, as `startDevelopment` takes it from the manifest. */
  function launcherOf({ pids, processStartTimes }: RuntimeStatusManifest) {
    const identity = processStartTimes.linuxIdentities?.launcher;
    return {
      pid: pids.launcher!,
      startTime: processStartTimes.launcher!,
      ...(identity ? { identity } : {}),
    };
  }

  const startChildren = () => ({
    vite: startDetached(),
    electron: startDetached(),
    backend: startDetached(),
  });

  test("stops Electron, the backend and Vite when their launcher is killed", async () => {
    const directory = await temporaryDirectory();
    const statusPath = path.join(directory, "status.json");
    const { launcher, guard } = await startLauncher(directory, statusPath);
    const children = startChildren();
    const recorded = statusFor(statusPath, { launcher: launcher.pid!, ...children });
    await writeFile(statusPath, JSON.stringify(recorded));
    await guard(launcherOf(recorded));
    expect(Object.values(children).map(alive)).toEqual([true, true, true]);
    launcher.kill("SIGKILL");
    await until(() => !Object.values(children).some(alive), "the profile's processes end");
    const status = async () => JSON.parse(await readFile(statusPath, "utf8")) as { status: string };
    await until(async () => (await status()).status === "failed", "the status says so");
    expect(await status()).toMatchObject({
      error: "The profile's launcher ended without stopping it",
    });
  });

  test("a dismissal stops what is left but not the launcher, which still exits by itself", async () => {
    const directory = await temporaryDirectory();
    const statusPath = path.join(directory, "status.json");
    const { launcher, guard, finish } = await startLauncher(directory, statusPath);
    const exited = new Promise<unknown>((resolve) =>
      launcher.once("exit", (code, signal) => resolve({ code, signal })),
    );
    const children = startChildren();
    const recorded = statusFor(statusPath, { launcher: launcher.pid!, ...children });
    await writeFile(statusPath, JSON.stringify(recorded));
    await guard(launcherOf(recorded));
    launcher.stdin!.end();
    // A stop signals the launcher before anything else, so by now it would have had it.
    await until(() => !Object.values(children).some(alive), "the residual processes end");
    expect(alive(launcher.pid!)).toBe(true);
    await finish();
    expect(await exited).toEqual({ code: 7, signal: null });
  });

  test.each(["another PID", "the same PID, without Linux identities"])(
    "leaves a profile alone that a later launcher with %s has started",
    async (later) => {
      const directory = await temporaryDirectory();
      const statusPath = path.join(directory, "status.json");
      const { launcher, guard } = await startLauncher(directory, statusPath);
      const newer = startChildren();
      const samePid = later !== "another PID";
      const status = statusFor(statusPath, {
        launcher: samePid ? launcher.pid! : process.pid,
        ...newer,
      });
      if (samePid) delete status.processStartTimes.linuxIdentities;
      const record = samePid
        ? { ...launcherOf(status), startTime: status.processStartTimes.launcher! - 60_000 }
        : profileOwner(launcher.pid!);
      const contents = JSON.stringify(status);
      await writeFile(statusPath, contents);
      await guard(record);
      const guardian = guardianOf(launcher.pid!);
      const guarding = () => processMatches(guardian.pid, guardian.startTime, guardian.identity);
      expect(guarding()).toBe(true);
      launcher.kill("SIGKILL");
      await until(() => !guarding(), "the guardian has finished");
      expect(Object.values(newer).map(alive)).toEqual([true, true, true]);
      expect(await readFile(statusPath, "utf8")).toBe(contents);
    },
  );
});

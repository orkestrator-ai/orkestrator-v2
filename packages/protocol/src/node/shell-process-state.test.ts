import { describe, expect, spyOn, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  decodeWaitStatus,
  groupHasLiveMember,
  readZombieExit,
  PROCESS_INSPECTION_OPTIONS,
} from "./shell-process-state.js";

const posixOnly = process.platform === "win32" ? test.skip : test;
const darwinOnly = process.platform === "darwin" ? test : test.skip;

/** One `ps` column of `pid`, or "" when there is no such process. */
function psColumn(column: "stat" | "comm", pid: number): string {
  return Bun.spawnSync(["ps", "-o", `${column}=`, "-p", String(pid)])
    .stdout.toString()
    .trim();
}

/** Polls until `done`. The limit is a hang watchdog, not a bound under test. */
async function settled(what: string, done: () => boolean): Promise<void> {
  const deadline = Date.now() + 20_000;
  while (!done()) {
    if (Date.now() >= deadline) throw new Error(`${what} within 20 s`);
    await Bun.sleep(10);
  }
}

/**
 * Waits for the file `$1`. Once the fixture has failed nothing creates it, so
 * the wait also ends when the fixture's directory `$2` is gone or, if the test
 * process was killed before removing that, after 6,000 polls (over a minute).
 */
const WAIT_FOR_RELEASE =
  'polls=0; until [ -e "$1" ]; do [ -d "$2" ] && [ "$polls" -lt 6000 ] || exit 1; polls=$((polls + 1)); sleep 0.01; done';

/**
 * Leaves `script`'s shell dead and unreaped: its parent execs into a `sleep` that
 * never waits. The PID comes through a file, so no pipe reader is involved. With
 * `ownGroup` only the zombie is left in the zombie's group.
 *
 * A shell reaps its children (bash, macOS's `sh`, as soon as they exit) and
 * `sleep` does not, so the script runs only once the parent is seen to be the
 * `sleep`. A fixed delay there let a loaded host reap it first, and then no
 * zombie ever appeared (flake 10384).
 */
async function withZombie(
  script: string,
  use: (zombiePid: number, parentPid: number) => void,
  {
    ownGroup = false,
    beforeRelease,
  }: { ownGroup?: boolean; beforeRelease?: (waitingPid: number) => void } = {},
): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), "orkestrator-process-state-"));
  const pidFile = path.join(directory, "pid");
  const releaseFile = path.join(directory, "release");
  const parent = spawn(
    "sh",
    [
      "-c",
      `${ownGroup ? "set -m; " : ""}sh -c '${WAIT_FOR_RELEASE}; ${script}' sh "$2" "$3" & echo $! > "$1"; exec sleep 60`,
      "sh",
      pidFile,
      releaseFile,
      directory,
    ],
    { detached: true, stdio: "ignore" },
  );
  try {
    await settled("the parent did not become a sleep", () =>
      psColumn("comm", parent.pid!).endsWith("sleep"),
    );
    // Written before the exec, so it is complete by now.
    const zombiePid = Number(await readFile(pidFile, "utf8"));
    beforeRelease?.(zombiePid);
    await writeFile(releaseFile, "");
    // Checking a group whose shell is still running would test something else.
    await settled(`no zombie appeared (pid ${zombiePid})`, () =>
      psColumn("stat", zombiePid).startsWith("Z"),
    );
    use(zombiePid, parent.pid!);
  } finally {
    parent.kill("SIGKILL");
    await rm(directory, { recursive: true, force: true });
  }
}

describe("withZombie", () => {
  for (const ownGroup of [false, true]) {
    posixOnly(
      `leaves no waiting child when it fails before the release (ownGroup=${ownGroup})`,
      async () => {
        let waitingPid = 0;
        await expect(
          withZombie("exit 0", () => {}, {
            ownGroup,
            beforeRelease: (pid) => {
              waitingPid = pid;
              expect(psColumn("stat", pid)).toMatch(/^[^Z]/);
              throw new Error("setup failed");
            },
          }),
        ).rejects.toThrow("setup failed");
        // Its parent is dead, so whether it is reaped is up to the host's init.
        await settled(`the waiting child ${waitingPid} did not exit`, () =>
          /^(?:Z|$)/.test(psColumn("stat", waitingPid)),
        );
      },
    );
  }
});

describe("decodeWaitStatus", () => {
  test("separates an exit code from a fatal signal", () => {
    expect(decodeWaitStatus(0)).toEqual({ code: 0, signal: null });
    expect(decodeWaitStatus(0x300)).toEqual({ code: 3, signal: null });
    expect(decodeWaitStatus(9)).toEqual({ code: null, signal: "SIGKILL" });
    expect(decodeWaitStatus(15)).toEqual({ code: null, signal: "SIGTERM" });
  });
});

describe("readZombieExit", () => {
  for (const [script, expected] of [
    ["exit 0", { code: 0, signal: null }],
    ["exit 3", { code: 3, signal: null }],
    ["kill -KILL $$", { code: null, signal: "SIGKILL" }],
  ] as const) {
    darwinOnly(`reports the true outcome of a zombie (${script})`, async () => {
      await withZombie(script, (zombiePid) => {
        expect(readZombieExit(zombiePid)).toEqual(expected);
      });
    });
  }

  darwinOnly("reports nothing for a process that is still running", async () => {
    await withZombie("exit 0", (_zombiePid, parentPid) => {
      expect(readZombieExit(parentPid)).toBeUndefined();
    });
  });

  darwinOnly("reports nothing for a process that is gone", () => {
    // A PID above any configured maximum never names a process.
    expect(readZombieExit(2 ** 22 + 1)).toBeUndefined();
  });
});

/**
 * Runs `use` with the macOS `ps -A` scan given time to finish. The product
 * bounds it at 100 ms and answers "unknown is yes" past that (tested below);
 * on a loaded host a real scan of every process takes longer, which made
 * these classification cases read `true` for an empty or zombie-only group
 * (flakes 9840, 7271). These check what a completed scan means, not its speed.
 */
function withUnhurriedInspection(use: () => void): void {
  const original = Bun.spawnSync;
  const inspection = spyOn(Bun, "spawnSync").mockImplementation(((
    args: string[],
    options: typeof PROCESS_INSPECTION_OPTIONS,
  ) =>
    args[0] === "/bin/ps"
      ? original(args, { ...options, timeout: 30_000 })
      : original(args, options)) as typeof Bun.spawnSync);
  try {
    use();
  } finally {
    inspection.mockRestore();
  }
}

describe("groupHasLiveMember", () => {
  posixOnly("sees a running member and ignores an empty group", async () => {
    await withZombie("exit 0", (_zombiePid, parentPid) => {
      withUnhurriedInspection(() => expect(groupHasLiveMember(parentPid)).toBe(true));
    });
    withUnhurriedInspection(() => expect(groupHasLiveMember(2 ** 22 + 1)).toBe(false));
  });

  posixOnly("does not count a zombie as a live member", async () => {
    await withZombie(
      "exit 0",
      (zombiePid) => {
        withUnhurriedInspection(() => expect(groupHasLiveMember(zombiePid)).toBe(false));
      },
      { ownGroup: true },
    );
  });
});

darwinOnly("process inspection times out and treats failed ps as unknown", () => {
  const original = Bun.spawnSync;
  const seen: object[] = [];
  const inspection = spyOn(Bun, "spawnSync").mockImplementation(((
    args: string[],
    options: object,
  ) => {
    if (args[0] !== "/bin/ps") return original(args, options);
    seen.push(options);
    return original(["sh", "-c", "exec sleep 30"], options);
  }) as typeof Bun.spawnSync);
  const start = Date.now();
  try {
    expect(readZombieExit(1)).toBeUndefined();
    expect(groupHasLiveMember(1)).toBe(true);
    expect(seen).toEqual([PROCESS_INSPECTION_OPTIONS, PROCESS_INSPECTION_OPTIONS]);
    expect(Date.now() - start).toBeLessThan(2000);
  } finally {
    inspection.mockRestore();
  }
});

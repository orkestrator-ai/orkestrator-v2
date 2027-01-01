import { afterEach, describe, expect, mock, test } from "bun:test";
import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { discoverSessionSshAgentSockets } from "../ssh-agent-socket.js";
import {
  fixPath,
  MAX_PATH_REDISCOVERY_INTERVAL_MS,
  PATH_REDISCOVERY_INTERVAL_MS,
  refreshPathForMissingTool,
} from "./fix-path.js";

const originalPath = process.env.PATH;
const originalShell = process.env.SHELL;
const originalVersion = process.env.ORKESTRATOR_VERSION;
const tempDirectories: string[] = [];

/**
 * The end of a fake login shell: runs the command it was given (`-ilc <command>`)
 * as a real one does after a profile that set PATH to `value`.
 */
const withPath = (value: string) => `PATH='${value}'; eval "$2"`;

afterEach(async () => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  if (originalShell === undefined) delete process.env.SHELL;
  else process.env.SHELL = originalShell;
  if (originalVersion === undefined) delete process.env.ORKESTRATOR_VERSION;
  else process.env.ORKESTRATOR_VERSION = originalVersion;
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
  mock.restore();
});

describe("fixPath", () => {
  const unixTest = process.platform === "win32" ? test.skip : test;

  unixTest("merges login-shell and inherited entries without logging path contents", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fix-path-"));
    tempDirectories.push(root);
    const shell = path.join(root, "fake-shell");
    const shellPrivatePath = path.join(root, "private-shell-tools");
    const inheritedPrivatePath = path.join(root, "private-inherited-tools");
    await fs.writeFile(
      shell,
      `#!/bin/sh\n${withPath(`${shellPrivatePath}${path.delimiter}/usr/bin`)}\n`,
    );
    await fs.chmod(shell, 0o755);
    process.env.SHELL = shell;
    process.env.PATH = [inheritedPrivatePath, "/usr/bin", "/bin"].join(path.delimiter);
    process.env.ORKESTRATOR_VERSION = "9.9.9-test";
    const info = mock((..._args: [message?: unknown]) => {});
    const originalInfo = console.info;
    console.info = info;

    try {
      // The fake shell prints at once, but a starved host can delay its exit
      // past the backend's five-second login-shell deadline, and fixPath then
      // (correctly) falls back without it. That deadline is not under test
      // here, so give it a hang watchdog inside the test budget.
      await fixPath({ loginShellTimeoutMs: 50_000 });
    } finally {
      console.info = originalInfo;
    }

    const entries = process.env.PATH?.split(path.delimiter) ?? [];
    expect(entries.slice(0, 4)).toEqual([
      shellPrivatePath,
      "/usr/bin",
      inheritedPrivatePath,
      "/bin",
    ]);
    expect(entries.filter((entry) => entry === "/usr/bin")).toHaveLength(1);
    expect(info).toHaveBeenCalledTimes(1);
    const logLine = String(info.mock.calls[0]?.[0]);
    expect(logLine).toContain("version=9.9.9-test");
    expect(logLine).toContain("loginShellPathResolved=true");
    expect(logLine).toContain("inheritedPathEntries=3");
    expect(logLine).toContain("loginShellPathEntries=2");
    expect(logLine).not.toContain(shellPrivatePath);
    expect(logLine).not.toContain(inheritedPrivatePath);
  });

  async function fakeShell(script: string): Promise<string> {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fix-path-"));
    tempDirectories.push(root);
    const shell = path.join(root, "fake-shell");
    await fs.writeFile(shell, `#!/bin/sh\n${script}\n`);
    await fs.chmod(shell, 0o755);
    return shell;
  }

  function silenceInfo(): () => string[] {
    const lines: string[] = [];
    const originalInfo = console.info;
    console.info = (line?: unknown) => {
      lines.push(String(line));
    };
    return () => {
      console.info = originalInfo;
      return lines;
    };
  }

  unixTest("runs the login shell without blocking the event loop", async () => {
    process.env.SHELL = await fakeShell(`/bin/sleep 0.3; ${withPath("/opt/from-shell")}`);
    process.env.PATH = ["/usr/bin", "/bin"].join(path.delimiter);
    const restore = silenceInfo();
    let ticks = 0;
    const ticker = setInterval(() => (ticks += 1), 10);
    try {
      const pending = fixPath({ loginShellTimeoutMs: 50_000 });
      // PATH is untouched until the shell answers: callers await before spawning.
      expect(process.env.PATH).toBe(["/usr/bin", "/bin"].join(path.delimiter));
      await pending;
    } finally {
      clearInterval(ticker);
      restore();
    }
    expect(ticks).toBeGreaterThan(5);
    expect(process.env.PATH?.split(path.delimiter)[0]).toBe("/opt/from-shell");
  });

  unixTest("a login shell past its deadline is abandoned and the inherited PATH kept", async () => {
    process.env.SHELL = await fakeShell(`/bin/sleep 30; ${withPath("/opt/too-late")}`);
    process.env.PATH = ["/opt/inherited", "/usr/bin"].join(path.delimiter);
    const restore = silenceInfo();
    const startedAt = performance.now();
    try {
      await fixPath({ loginShellTimeoutMs: 200 });
    } finally {
      const lines = restore();
      expect(lines.join("\n")).toContain("loginShellPathResolved=false");
    }
    expect(performance.now() - startedAt).toBeLessThan(10_000);
    const entries = process.env.PATH?.split(path.delimiter) ?? [];
    expect(entries.slice(0, 2)).toEqual(["/opt/inherited", "/usr/bin"]);
    expect(entries).not.toContain("/opt/too-late");
  });

  unixTest("falls back when spawning the shell throws synchronously", async () => {
    process.env.SHELL = "/bin/sh";
    process.env.PATH = "/inherited";
    await fixPath({
      spawnForTests: () => {
        throw new Error("spawn failed");
      },
    });
    expect(process.env.PATH?.split(path.delimiter)).toContain("/opt/homebrew/bin");
    expect(process.env.PATH?.split(path.delimiter)[0]).toBe("/inherited");
  });

  unixTest("aborting PATH discovery terminates the owned login shell", async () => {
    process.env.SHELL = await fakeShell("exec /bin/sleep 30");
    const abort = new AbortController();
    const exited = Promise.withResolvers<NodeJS.Signals | null>();
    const spawned = Promise.withResolvers<void>();
    const pending = fixPath({
      signal: abort.signal,
      loginShellTimeoutMs: 50_000,
      spawnForTests: (...args) => {
        const child = spawn(...args);
        child.once("spawn", () => spawned.resolve());
        child.once("exit", (_code, signal) => exited.resolve(signal));
        return child;
      },
    });
    await spawned.promise;
    abort.abort();
    await pending;
    expect(await exited.promise).toBe("SIGTERM");
  });

  unixTest("session discovery finds gpgconf from a delayed login PATH", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-gpg-path-"));
    tempDirectories.push(root);
    const socket = path.join(root, "ssh-agent.sock");
    await fs.writeFile(
      path.join(root, "gpgconf"),
      `#!/bin/sh
printf '%s\n' '${socket}'
`,
      { mode: 0o755 },
    );
    await fs.writeFile(path.join(root, "launchctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    process.env.SHELL = await fakeShell(`/bin/sleep 0.1; ${withPath(root)}`);
    process.env.PATH = "/inherited";
    await fixPath({ loginShellTimeoutMs: 50_000 });
    expect(await discoverSessionSshAgentSockets("darwin")).toEqual([socket]);
  });

  unixTest("a failing login shell keeps the inherited PATH", async () => {
    process.env.SHELL = await fakeShell(`${withPath("/opt/partial")}; exit 3`);
    process.env.PATH = ["/opt/inherited", "/usr/bin"].join(path.delimiter);
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000 });
    } finally {
      restore();
    }
    const entries = process.env.PATH?.split(path.delimiter) ?? [];
    expect(entries[0]).toBe("/opt/inherited");
    expect(entries).not.toContain("/opt/partial");
  });

  /** A login shell whose profile sets PATH to what `answer` holds now, and how often it ran. */
  async function editableShell(answer: string) {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fix-path-"));
    tempDirectories.push(root);
    const answerFile = path.join(root, "answer");
    const runs = path.join(root, "runs");
    await fs.writeFile(answerFile, answer);
    await fs.writeFile(runs, "");
    process.env.SHELL = await fakeShell(
      `echo run >>'${runs}'; PATH="$(/bin/cat '${answerFile}')"; eval "$2"`,
    );
    process.env.PATH = ["/usr/bin", "/bin"].join(path.delimiter);
    return {
      answer: (value: string) => fs.writeFile(answerFile, value),
      runs: async () => (await fs.readFile(runs, "utf8")).split("\n").filter(Boolean).length,
    };
  }
  const pathEntries = () => process.env.PATH?.split(path.delimiter) ?? [];
  const afterInterval = { now: () => performance.now() + PATH_REDISCOVERY_INTERVAL_MS + 1 };

  unixTest("a missing tool has the login shell asked again, once per interval", async () => {
    const shell = await editableShell("/opt/before");
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000 });
      await shell.answer("/opt/installed-later");

      await refreshPathForMissingTool();
      expect(await shell.runs()).toBe(1);
      expect(pathEntries()).not.toContain("/opt/installed-later");

      await Promise.all([
        refreshPathForMissingTool(afterInterval),
        refreshPathForMissingTool(afterInterval),
      ]);
      expect(await shell.runs()).toBe(2);
      // What the shell no longer names is kept: something may still use it.
      expect(pathEntries()).toEqual(
        expect.arrayContaining(["/opt/installed-later", "/opt/before", "/usr/bin"]),
      );
    } finally {
      const lines = restore();
      expect(lines).toHaveLength(2);
      expect(lines[1]).toContain("startup=false");
    }
  });

  unixTest("asking again without anything new keeps PATH and logs nothing", async () => {
    await editableShell("/opt/before");
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000 });
      const before = process.env.PATH;
      await refreshPathForMissingTool(afterInterval);
      expect(process.env.PATH).toBe(before);
    } finally {
      expect(restore()).toHaveLength(1);
    }
  });

  unixTest("a login shell that missed the startup deadline is asked again at once", async () => {
    const restore = silenceInfo();
    try {
      let spawned = 0;
      process.env.SHELL = await fakeShell(withPath("/opt/slow-profile"));
      process.env.PATH = "/usr/bin";
      await fixPath({
        loginShellTimeoutMs: 50_000,
        spawnForTests: (...args) => {
          spawned += 1;
          if (spawned === 1) throw new Error("no answer at startup");
          return spawn(...args);
        },
      });
      expect(pathEntries()).not.toContain("/opt/slow-profile");
      await refreshPathForMissingTool();
      expect(pathEntries()[0]).toBe("/opt/slow-profile");
      // That answer stands for the interval like any other.
      await refreshPathForMissingTool();
      expect(spawned).toBe(2);
    } finally {
      restore();
    }
  });

  unixTest("a stopping backend starts no login shell", async () => {
    const shell = await editableShell("/opt/before");
    const abort = new AbortController();
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000, signal: abort.signal });
      abort.abort();
      await refreshPathForMissingTool(afterInterval);
      expect(await shell.runs()).toBe(1);
    } finally {
      restore();
    }
  });

  unixTest("takes only PATH from a shell that prints text around it", async () => {
    process.env.SHELL = await fakeShell(`echo hello; eval "$2"; echo bye`);
    process.env.PATH = ["/opt/inherited", "/usr/bin"].join(path.delimiter);
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000 });
      const startup = process.env.PATH;
      expect(pathEntries().slice(0, 2)).toEqual(["/opt/inherited", "/usr/bin"]);
      expect(startup).not.toMatch(/hello|bye|ORKESTRATOR/);
      for (let repeat = 0; repeat < 3; repeat += 1) {
        await refreshPathForMissingTool({ force: true });
        expect(process.env.PATH).toBe(startup);
      }
    } finally {
      restore();
    }
  });

  unixTest("a profile with a new directory in every shell does not lengthen PATH", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "ork-fix-path-"));
    tempDirectories.push(root);
    const runs = path.join(root, "runs");
    await fs.writeFile(runs, "");
    process.env.SHELL = await fakeShell(
      `echo run >>'${runs}'; n=$(/usr/bin/wc -l <'${runs}'); n=$((n)); PATH="/opt/shell-$n:$PATH"; eval "$2"`,
    );
    process.env.PATH = ["/usr/bin", "/bin"].join(path.delimiter);
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000 });
      for (let repeat = 0; repeat < 3; repeat += 1) {
        await refreshPathForMissingTool({ force: true });
      }
      // The startup answer and the latest one, not the two in between.
      expect(pathEntries().filter((entry) => entry.startsWith("/opt/shell-"))).toEqual([
        "/opt/shell-4",
        "/opt/shell-1",
      ]);
    } finally {
      restore();
    }
  });

  unixTest.each([
    ["holds a line break", "/opt/one\n/opt/two"],
    ["is far too long", `/opt/${"x".repeat(40_000)}`],
  ])("keeps the last PATH when the shell's answer %s", async (_case, answer) => {
    const shell = await editableShell("/opt/before");
    const restore = silenceInfo();
    try {
      await fixPath({ loginShellTimeoutMs: 50_000 });
      await shell.answer("/opt/later");
      await refreshPathForMissingTool({ force: true });
      const before = process.env.PATH;
      expect(pathEntries()[0]).toBe("/opt/later");
      await shell.answer(answer);
      await refreshPathForMissingTool({ force: true });
      expect(await shell.runs()).toBe(3);
      expect(process.env.PATH).toBe(before);
    } finally {
      restore();
    }
  });

  unixTest("a tool that stays missing has the shell asked ever less often", async () => {
    let asked = 0;
    process.env.SHELL = await fakeShell(withPath("/opt/before"));
    process.env.PATH = "/usr/bin";
    const restore = silenceInfo();
    try {
      await fixPath({
        loginShellTimeoutMs: 50_000,
        spawnForTests: (...args) => {
          asked += 1;
          return spawn(...args);
        },
      });
      // A whole number of milliseconds, so the sums below are exact.
      const start = Math.ceil(performance.now());
      const pollAt = async (minute: number, force = false) => {
        const before = asked;
        await refreshPathForMissingTool({ force, now: () => start + minute * 60_000 });
        return asked > before;
      };
      const askedAt: number[] = [];
      for (let minute = 1; minute <= 300; minute += 1) {
        if (await pollAt(minute)) askedAt.push(minute);
      }
      expect(askedAt).toEqual([1, 3, 6, 12, 24, 48, 96, 156, 216, 276]);
      expect(MAX_PATH_REDISCOVERY_INTERVAL_MS).toBe(60 * 60_000);

      // A user who asks is answered at once, and the wait starts over.
      expect(await pollAt(301, true)).toBe(true);
      expect(await pollAt(302)).toBe(true);
      expect(await pollAt(303)).toBe(false);
    } finally {
      restore();
    }
  });
});

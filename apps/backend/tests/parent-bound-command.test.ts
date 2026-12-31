import { afterEach, describe, expect, test } from "bun:test";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isRecordedProcessAlive, processStartIdentity } from "../src/core/process-identity";
import {
  PARENT_BOUND_FUNCTIONS,
  PARENT_BOUND_SCRIPT,
  spawnCommand,
  spawnParentBoundCommand,
} from "../src/core/shell";

/**
 * What ends a follower (`docker events`, `docker logs -f`), and that nothing
 * is left when it ends. The commands are stand-ins that run far longer than any
 * case, and end by themselves after a minute or so should everything else fail;
 * no Docker is involved.
 */

const SHELL_MODULE = path.join(import.meta.dir, "../src/core/shell.ts");
const OOM_MODULE = path.join(import.meta.dir, "../src/core/containers/oom-events.ts");
/** The wrapper gives up on SIGTERM after about two seconds; a busy host is slower. */
const GONE_WITHIN_MS = 20_000;
const TEST_TIMEOUT_MS = 45_000;

const RUN_FOR_A_MINUTE = "n=0; while [ $n -lt 1200 ]; do n=$((n+1)); sleep 0.05; done";
/** Reports its PID, then runs until it is stopped. */
const PLAIN = "echo $$; exec sleep 60";
/**
 * The first SIGTERM has no effect, as when it reaches the freshly forked
 * command while that still carries the wrapper's trap. The second one ends it,
 * and it says so: SIGKILL would leave it no chance to.
 */
const LOSES_FIRST_SIGTERM = `trap 'trap "echo ended by SIGTERM; exit 0" TERM' TERM; echo $$; ${RUN_FOR_A_MINUTE}`;
/** No SIGTERM ends it; it reports each one. */
const OUTLASTS_SIGTERM = `trap "echo still here" TERM; echo $$; ${RUN_FOR_A_MINUTE}`;

/** The wrapper's step after starting the command, before it knows the PID. */
const WRAPPER_NOTES_COMMAND = 'i=$(born "$!")';
/** The launcher's step before it starts the stdin watcher and the command. */
const LAUNCHER_STARTS = 'i=$(born "$c")';

/** The real script with `inserted` run just before one of its lines. */
const widened = (line: string, inserted: string) => {
  expect(PARENT_BOUND_SCRIPT.split("\n").filter((candidate) => candidate === line)).toHaveLength(1);
  return PARENT_BOUND_SCRIPT.replace(`\n${line}\n`, () => `\n${inserted}\n${line}\n`);
};

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const eventually = async (condition: () => boolean) => {
  const deadline = Date.now() + GONE_WITHIN_MS;
  while (!condition() && Date.now() < deadline) await Bun.sleep(25);
  return condition();
};

const waitForDeath = (pid: number) => eventually(() => !isAlive(pid));

/** A child with everything it and its descendants printed so far. */
const observe = (child: ChildProcess) => {
  const seen = { output: "", closed: false };
  child.stdout!.on("data", (chunk) => (seen.output += String(chunk)));
  child.stderr?.resume();
  // `close` waits for every holder of the output pipes.
  child.once("close", () => (seen.closed = true));
  const pid = () => Number(/^\d+$/m.exec(seen.output.replace(/[^\n]*$/, ""))?.[0] ?? 0);
  return {
    child,
    output: () => seen.output,
    closed: () => seen.closed,
    pid,
    /** The PID the command printed. */
    reported: async () => {
      expect(await eventually(() => pid() > 1)).toBe(true);
      return pid();
    },
    printed: async (text: string) => {
      expect(await eventually(() => seen.output.includes(text))).toBe(true);
    },
  };
};
type Observed = ReturnType<typeof observe>;

describe.skipIf(process.platform === "win32")("a parent-bound command ends", () => {
  /** Everything this file started; a failing case must not leave it running. */
  const observed: Observed[] = [];
  const commands: Array<{ pid: number; start: string | null }> = [];
  const track = (child: ChildProcess) => {
    const entry = observe(child);
    observed.push(entry);
    return entry;
  };

  afterEach(async () => {
    const started = observed.splice(0);
    for (const { child, closed, pid } of started) {
      child.kill("SIGKILL");
      child.stdin?.destroy();
      // An open pipe is still held by the command, so its PID is still its own.
      // A stand-in backend holds its pipe itself; its command is checked below.
      if (commands.some((command) => command.pid === pid())) continue;
      if (!closed() && pid() > 1 && isAlive(pid())) process.kill(pid(), "SIGKILL");
    }
    for (const { pid, start } of commands.splice(0)) {
      if (start && isRecordedProcessAlive(pid, start)) process.kill(pid, "SIGKILL");
    }
    expect(await eventually(() => started.every((entry) => entry.closed()))).toBe(true);
  }, TEST_TIMEOUT_MS);

  const follow = async (command: string, script?: string) => {
    const args = ["-c", command];
    const follower = track(
      script
        ? spawnCommand("/bin/sh", ["-c", script, "orkestrator-follower", "/bin/sh", ...args])
        : spawnParentBoundCommand("/bin/sh", args),
    );
    return { ...follower, wrapper: follower.child, command: await follower.reported() };
  };

  const endings = {
    "the wrapper gets SIGTERM": (wrapper) => wrapper.kill("SIGTERM"),
    "the wrapper gets SIGINT": (wrapper) => wrapper.kill("SIGINT"),
    "the wrapper gets SIGHUP": (wrapper) => wrapper.kill("SIGHUP"),
    "the wrapper gets SIGKILL": (wrapper) => wrapper.kill("SIGKILL"),
    "the backend's end of stdin closes": (wrapper) => wrapper.stdin!.end(),
  } satisfies Record<string, (wrapper: ChildProcess) => unknown>;

  for (const [name, end] of Object.entries(endings)) {
    test(
      `when ${name}: a plain command`,
      async () => {
        const { wrapper, command } = await follow(PLAIN);
        end(wrapper);
        expect(await waitForDeath(command)).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      `when ${name}: a command that loses the first SIGTERM, by a later one`,
      async () => {
        const { wrapper, command, printed } = await follow(LOSES_FIRST_SIGTERM);
        end(wrapper);
        expect(await waitForDeath(command)).toBe(true);
        await printed("ended by SIGTERM");
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "when it outlasts SIGTERM, by SIGKILL",
    async () => {
      // Together, because each waits out the two seconds SIGTERM is given.
      const [signalled, closed] = await Promise.all([
        follow(OUTLASTS_SIGTERM),
        follow(OUTLASTS_SIGTERM),
      ]);
      signalled.wrapper.kill("SIGTERM");
      closed.wrapper.stdin!.end();
      expect(
        await Promise.all([waitForDeath(signalled.command), waitForDeath(closed.command)]),
      ).toEqual([true, true]);
    },
    TEST_TIMEOUT_MS,
  );

  describe("when the wrapper has not noted the command yet", () => {
    const slowed = () => widened(WRAPPER_NOTES_COMMAND, "echo noting\nsleep 1");

    test(
      "and gets SIGTERM, which it delivers until the command is gone",
      async () => {
        const { wrapper, command, printed } = await follow(LOSES_FIRST_SIGTERM, slowed());
        await printed("noting");
        wrapper.kill("SIGTERM");
        expect(await waitForDeath(command)).toBe(true);
        await printed("ended by SIGTERM");
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "and gets SIGKILL",
      async () => {
        const { wrapper, command, printed } = await follow(PLAIN, slowed());
        await printed("noting");
        wrapper.kill("SIGKILL");
        expect(await waitForDeath(command)).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );

    test(
      "and gets SIGKILL while it delivers a remembered SIGTERM",
      async () => {
        const { wrapper, command, printed } = await follow(OUTLASTS_SIGTERM, slowed());
        await printed("noting");
        wrapper.kill("SIGTERM");
        await printed("still here");
        wrapper.kill("SIGKILL");
        expect(await waitForDeath(command)).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  });

  test(
    "when the wrapper gets SIGKILL before the stdin watcher has started",
    async () => {
      // The launcher reports the PID here: it becomes the command.
      const script = widened(LAUNCHER_STARTS, "echo $$\nsleep 1");
      const { wrapper, command } = await follow("exec sleep 60", script);
      wrapper.kill("SIGKILL");
      expect(await waitForDeath(command)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "when it is stopped while it is still starting",
    async () => {
      // The real race, on top of the widened phases above. Each stop follows its
      // own start by 0 to 19 ms, so the first ones land before the command runs.
      const followers: Observed[] = [];
      for (let index = 0; index < 40; index += 1) {
        const follower = track(spawnParentBoundCommand("/bin/sh", ["-c", PLAIN]));
        followers.push(follower);
        const delay = Math.floor(index / 2);
        if (delay > 0) await Bun.sleep(delay);
        if (index % 2) follower.child.stdin!.end();
        else follower.child.kill("SIGTERM");
      }
      // The command holds the output pipes, so none is left once all are closed.
      await eventually(() => followers.every((follower) => follower.closed()));
      expect(followers.filter((follower) => !follower.closed())).toHaveLength(0);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "by itself, and leaves no stdin watcher",
    async () => {
      const token = `follower-${randomUUID()}`;
      const running = () =>
        spawnSync("ps", ["-axww", "-o", "args="], { encoding: "utf8" }).stdout.split(token).length -
        1;
      const follower = track(
        spawnParentBoundCommand("/bin/sh", ["-c", "echo $$; sleep 2; exit 7", token]),
      );
      await follower.reported();
      // The wrapper, the watcher and the command.
      expect(running()).toBeGreaterThanOrEqual(3);
      expect(await eventually(() => follower.closed())).toBe(true);
      expect(follower.child.exitCode).toBe(7);
      expect(await eventually(() => running() === 0)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "without a signal to a later process that got its PID",
    async () => {
      const replacement = spawn("sleep", ["60"], { stdio: ["ignore", "pipe", "ignore"] });
      track(replacement);
      const replacementExit = new Promise<NodeJS.Signals | null>((resolve) =>
        replacement.once("exit", (_code, signal) => resolve(signal)),
      );
      // macOS gives start times in whole seconds.
      await Bun.sleep(1_100);
      // A PID cannot be reused on demand. Between the first signal and the next
      // look, the noted number comes to name the replacement instead.
      const stopper = track(
        spawnCommand("/bin/sh", [
          "-c",
          [
            PARENT_BOUND_FUNCTIONS,
            "sleep 60 &",
            "c=$!",
            "original=$c",
            'i=$(born "$c")',
            `sleep() { c=${replacement.pid}; command sleep 0.1; }`,
            "end",
            'wait "$original"',
            'echo "original $?, rounds $n"',
          ].join("\n"),
        ]),
      );
      expect(await eventually(() => stopper.closed())).toBe(true);
      expect(stopper.output()).toBe("original 143, rounds 1\n");
      // The first signal to reach it is this one.
      replacement.kill("SIGHUP");
      expect(await replacementExit).toBe("SIGHUP");
    },
    TEST_TIMEOUT_MS,
  );

  /**
   * A stand-in backend process: starts one follower and prints the command's
   * PID. It exits when this test process is gone, which closes its stdin, and
   * after a minute at the latest.
   */
  const startBackend = async (body: string) => {
    const backend = track(
      spawn(
        process.execPath,
        [
          "-e",
          `
            const leave = () => process.exit(3);
            process.stdin.on("end", leave).on("error", leave).resume();
            setTimeout(leave, 60_000);
            ${body}
          `,
        ],
        { stdio: ["pipe", "pipe", "inherit"] },
      ),
    );
    const exited = new Promise<void>((resolve) => backend.child.once("exit", () => resolve()));
    const command = await backend.reported();
    commands.push({ pid: command, start: processStartIdentity(command) });
    expect(isAlive(command)).toBe(true);
    return { backend: backend.child, exited, command };
  };
  const FOLLOWS = `
    const { spawnParentBoundCommand } = await import(${JSON.stringify(SHELL_MODULE)});
    spawnParentBoundCommand("/bin/sh", ["-c", ${JSON.stringify(LOSES_FIRST_SIGTERM)}])
      .stdout.pipe(process.stdout);
  `;

  test(
    "when its backend is killed with SIGKILL",
    async () => {
      const { backend, exited, command } = await startBackend(FOLLOWS);
      backend.kill("SIGKILL");
      await exited;
      expect(await waitForDeath(command)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "when its backend exits without stopping it, as these do if the test runner dies",
    async () => {
      const { backend, exited, command } = await startBackend(FOLLOWS);
      backend.stdin!.end();
      await exited;
      expect(backend.exitCode).toBe(3);
      expect(await waitForDeath(command)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "when its backend stops the Docker event watcher and exits",
    async () => {
      const { backend, exited, command } = await startBackend(`
        const { spawnParentBoundCommand } = await import(${JSON.stringify(SHELL_MODULE)});
        const { ContainerOomEvents } = await import(${JSON.stringify(OOM_MODULE)});
        const events = new ContainerOomEvents(() => {
          const child = spawnParentBoundCommand("/bin/sh", ["-c", ${JSON.stringify(LOSES_FIRST_SIGTERM)}]);
          child.stdout.once("data", (line) => process.stdout.write(line));
          return child;
        });
        events.start("test-owner");
        process.stdin.once("data", () => { events.stop(); process.exit(0); });
      `);
      backend.stdin!.write("stop\n");
      await exited;
      expect(backend.exitCode).toBe(0);
      expect(await waitForDeath(command)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});

import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { spawnParentBoundCommand } from "../src/core/shell";

/**
 * What ends a follower (`docker events`, `docker logs -f`), and that nothing
 * is left when it ends. The commands are stand-ins that run far longer than any
 * case; no Docker is involved.
 */

const SHELL_MODULE = path.join(import.meta.dir, "../src/core/shell.ts");
const OOM_MODULE = path.join(import.meta.dir, "../src/core/containers/oom-events.ts");
/** The wrapper gives up on SIGTERM after about two seconds; a busy host is slower. */
const GONE_WITHIN_MS = 20_000;
const TEST_TIMEOUT_MS = 45_000;

/** Reports its PID, then runs until it is stopped. */
const PLAIN = "echo $$; exec sleep 60";
/**
 * The first SIGTERM has no effect, as when it reaches the freshly forked
 * command while that still carries the wrapper's trap.
 */
const LOSES_FIRST_SIGTERM = 'trap "trap - TERM" TERM; echo $$; while :; do sleep 0.05; done';
/** No SIGTERM ends it. */
const IGNORES_SIGTERM = 'trap "" TERM; echo $$; while :; do sleep 0.05; done';

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const waitForDeath = async (pid: number) => {
  const deadline = Date.now() + GONE_WITHIN_MS;
  while (isAlive(pid) && Date.now() < deadline) await Bun.sleep(25);
  return !isAlive(pid);
};

const firstLine = async (child: ChildProcess) => {
  let output = "";
  for await (const chunk of child.stdout!.iterator({ destroyOnReturn: false })) {
    output += String(chunk);
    if (output.includes("\n")) break;
  }
  return output.split("\n")[0]!.trim();
};

describe.skipIf(process.platform === "win32")("a parent-bound command ends", () => {
  /** PIDs this file started; a failing case must not leave them running. */
  const started = new Set<number>();
  afterEach(() => {
    for (const pid of started) if (isAlive(pid)) process.kill(pid, "SIGKILL");
    started.clear();
  });

  const follow = async (script: string) => {
    const wrapper = spawnParentBoundCommand("/bin/sh", ["-c", script]);
    const command = Number(await firstLine(wrapper));
    expect(command).toBeGreaterThan(1);
    started.add(command);
    return { wrapper, command };
  };

  const endings = {
    "the wrapper gets SIGTERM": (wrapper) => wrapper.kill("SIGTERM"),
    "the wrapper gets SIGINT": (wrapper) => wrapper.kill("SIGINT"),
    "the wrapper gets SIGHUP": (wrapper) => wrapper.kill("SIGHUP"),
    "the wrapper gets SIGKILL": (wrapper) => wrapper.kill("SIGKILL"),
    "the backend's end of stdin closes": (wrapper) => wrapper.stdin.end(),
  } satisfies Record<string, (wrapper: ReturnType<typeof spawnParentBoundCommand>) => unknown>;

  for (const [name, end] of Object.entries(endings)) {
    test.each([
      ["a plain command", PLAIN],
      ["a command that loses the first SIGTERM", LOSES_FIRST_SIGTERM],
    ])(
      `when ${name}: %s`,
      async (_label, script) => {
        const { wrapper, command } = await follow(script);
        end(wrapper);
        expect(await waitForDeath(command)).toBe(true);
      },
      TEST_TIMEOUT_MS,
    );
  }

  test(
    "when it ignores SIGTERM, by SIGKILL",
    async () => {
      // Together, because each waits out the two seconds SIGTERM is given.
      const [signalled, closed] = [await follow(IGNORES_SIGTERM), await follow(IGNORES_SIGTERM)];
      signalled.wrapper.kill("SIGTERM");
      closed.wrapper.stdin.end();
      expect(
        await Promise.all([waitForDeath(signalled.command), waitForDeath(closed.command)]),
      ).toEqual([true, true]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "when it is stopped while it is still starting",
    async () => {
      // The real race. The wrapper's `close` waits for every holder of its
      // stdout, so it fires only once neither a shell nor the command is left.
      const wrappers = Array.from({ length: 40 }, () => spawnParentBoundCommand("sleep", ["60"]));
      const closed = wrappers.map(
        (wrapper) => new Promise<void>((resolve) => wrapper.once("close", () => resolve())),
      );
      for (const [index, wrapper] of wrappers.entries()) {
        wrapper.stdout.resume();
        wrapper.stderr.resume();
        setTimeout(
          () => (index % 2 ? wrapper.stdin.end() : wrapper.kill("SIGTERM")),
          Math.floor(index / 2),
        );
      }
      let open = wrappers.length;
      for (const done of closed) void done.then(() => (open -= 1));
      await Promise.race([Promise.all(closed), Bun.sleep(GONE_WITHIN_MS)]);
      expect(open).toBe(0);
    },
    TEST_TIMEOUT_MS,
  );

  /** A stand-in backend process: starts one follower and prints the command's PID. */
  const startBackend = async (body: string) => {
    const backend = spawn(process.execPath, ["-e", body], { stdio: ["pipe", "pipe", "inherit"] });
    started.add(backend.pid!);
    const exited = new Promise<void>((resolve) => backend.once("exit", () => resolve()));
    const command = Number(await firstLine(backend));
    expect(command).toBeGreaterThan(1);
    started.add(command);
    expect(isAlive(command)).toBe(true);
    return { backend, exited, command };
  };

  test(
    "when its backend is killed with SIGKILL",
    async () => {
      const { backend, exited, command } = await startBackend(`
        const { spawnParentBoundCommand } = await import(${JSON.stringify(SHELL_MODULE)});
        spawnParentBoundCommand("/bin/sh", ["-c", ${JSON.stringify(LOSES_FIRST_SIGTERM)}])
          .stdout.pipe(process.stdout);
        setInterval(() => {}, 1000);
      `);
      backend.kill("SIGKILL");
      await exited;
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

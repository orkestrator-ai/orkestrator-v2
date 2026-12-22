import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { StorageService } from "../src/core/storage";
import { runCommand } from "../src/core/shell";
import { destination, type ShellProcess } from "../src/core/nodes/remote-shell-process";

/**
 * A remote shell in a real container, through the production launch and stop.
 * Only here can the root supervisor adopt, end and prove the end of processes
 * that dropped the shell's environment, session or uid.
 */
const IMAGE = process.env.ORKESTRATOR_QUALIFICATION_IMAGE?.trim() ?? "";
const enabled = process.env.RUN_LIVE_DOCKER_TESTS === "1" && !!IMAGE;
const live = enabled ? test : test.skip;
const LABEL = `orkestrator.agent-session=${process.env.ORKESTRATOR_AGENT_SESSION_ID ?? `remote-shell-${process.pid}`}`;
const docker = async (...args: string[]) =>
  (await runCommand("docker", args, { timeoutMs: 60_000 })).stdout.trim();
const root = (command: string) => docker("exec", "--user", "0", container, "sh", "-c", command);

let container = "";
const open: ShellProcess[] = [];
beforeAll(async () => {
  if (!enabled) return;
  const options = ["--init", "--label", LABEL, "--network", "none", "--entrypoint", "sleep"];
  container = await docker("run", "-d", ...options, IMAGE, "infinity");
  // A way for the shell to leave a process it may not signal itself.
  await root("echo 'node ALL=(root) NOPASSWD: /bin/sleep' > /etc/sudoers.d/remote-shell-test");
}, 120_000);
afterEach(async () => {
  for (const shell of open.splice(0)) await shell.stop();
}, 60_000);
afterAll(async () => {
  if (container) await docker("rm", "-f", "-v", container);
}, 60_000);

async function launch() {
  const storage = {
    getEnvironment: async () => ({
      environmentType: "containerized",
      status: "running",
      containerId: container,
      networkAccessMode: "full",
    }),
  } as unknown as StorageService;
  const shell = (await destination(storage, "env-1")).launch();
  open.push(shell);
  let printed = "";
  const exited = new Promise<number>((resolve) => shell.onExit((event) => resolve(event.exitCode)));
  return {
    shell,
    exited,
    /** Runs a line and returns what it prints before its end marker. */
    async run(line: string): Promise<string> {
      const from = printed.length;
      shell.write(`${line}\necho "end"-of-line\n`);
      const deadline = Date.now() + 8_000;
      while (!printed.slice(from).includes("end-of-line")) {
        if (Date.now() > deadline) throw new Error(`No answer: ${printed.slice(from)}`);
        await Bun.sleep(20);
      }
      return printed.slice(from);
    },
    async ready() {
      await shell.ready;
      shell.onData((data) => (printed += data));
    },
  };
}
/** Waits until the daemon knows of no exec, one it has yet to start included. */
async function execsOver() {
  const deadline = Date.now() + 10_000;
  while ((await docker("inspect", "--format", "{{len .ExecIDs}}", container)) !== "0") {
    if (Date.now() > deadline) throw new Error("An exec is still running.");
    await Bun.sleep(50);
  }
}
/** Everything alive in the container but its own init, `sleep` and this look. */
const left = async () =>
  (await root("ps -eo user:20,args --no-headers"))
    .split("\n")
    .filter((line) => !/docker-init|tini|sleep infinity|ps -eo|sh -c ps/.test(line));
const HIDDEN = [
  // No marker, no session, no terminal.
  "env -i setsid sleep 301 </dev/null >/dev/null 2>&1 &",
  "(trap '' HUP; exec -a renamed sleep 302) &",
  // Another user's, so neither readable nor killable by the shell's.
  "sudo sleep 303 </dev/null >/dev/null 2>&1 &",
].join(" ");

live(
  "a stop ends everything a shell started, whatever it did to hide",
  async () => {
    const session = await launch();
    await session.ready();
    const where = await session.run('id -u; id -G; pwd; echo "$HOME $PATH"; tty; ps -o tty= -p $$');
    expect(where).toMatch(/1000\r?\n/);
    expect(where).toContain("/workspace");
    expect(where).toContain("npm-global");
    expect(where).toMatch(/\/dev\/pts\/\d/);
    await session.run(HIDDEN);
    // The proof is out of the shell's reach.
    const refused = await session.run(
      "kill -9 $PPID; rm -rf /run/orkestrator-remote-shells; ls /run/orkestrator-remote-shells",
    );
    expect(refused).toContain("not permitted");
    expect(refused).toContain("Permission denied");
    expect((await left()).filter((line) => /sleep 30|renamed/.test(line)).length).toBeGreaterThan(
      2,
    );
    expect(await session.shell.stop()).toBe(true);
    expect(await left()).toEqual([]);
    expect(await session.shell.stop()).toBe(true);
  },
  60_000,
);

live(
  "a shell that exits takes its background processes with it",
  async () => {
    const session = await launch();
    await session.ready();
    await session.run(HIDDEN);
    session.shell.write("exit 3\nexit 3\n");
    expect(await session.exited).toBe(3);
    expect(await left()).toEqual([]);
    expect(await session.shell.stop()).toBe(true);
  },
  60_000,
);

live(
  "a shell launched while its stop runs never outlives it",
  async () => {
    for (let round = 0; round < 5; round++) {
      const session = await launch();
      session.shell.ready.catch(() => undefined);
      await Bun.sleep(round * 25);
      expect(await session.shell.stop()).toBe(true);
      await session.exited;
      // The exec may only now arrive in the container; the fence is waiting.
      await execsOver();
      expect(await left()).toEqual([]);
    }
  },
  90_000,
);

live(
  "a lost supervisor is reported as unconfirmed until the container restarts",
  async () => {
    const session = await launch();
    await session.ready();
    await session.run("env -i setsid sleep 304 </dev/null >/dev/null 2>&1 &");
    await root("kill -9 $(cut -d' ' -f2 /run/orkestrator-remote-shells/*.run)");
    await session.exited;
    expect(await session.shell.stop()).toBe(false);
    // What still carried the token is ended; what dropped it is why it is false.
    expect((await left()).map((line) => line.trim().split(/\s+/).slice(1).join(" "))).toEqual([
      "sleep 304",
    ]);
    await docker("restart", "-t", "1", container);
    expect(await session.shell.stop()).toBe(true);
    expect(await left()).toEqual([]);
  },
  90_000,
);

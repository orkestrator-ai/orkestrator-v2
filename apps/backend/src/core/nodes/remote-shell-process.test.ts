import { expect, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import type { PtyExitEvent, PtyProcess, SpawnPtyOptions } from "../pty.js";
import type { StorageService } from "../storage/index.js";
import { withEnvironmentDraining } from "../containers/index.js";
import { destination, shellHost, type ShellHost } from "./remote-shell-process.js";

const CONTAINER = "a".repeat(64);
const WORKSPACE_ENV = {
  environmentType: "containerized",
  status: "running",
  containerId: CONTAINER,
  networkAccessMode: "full",
};
function storageWith(environment: unknown) {
  return { getEnvironment: async () => environment } as unknown as StorageService;
}
/** A host whose PTYs and container stops the test drives. */
function fakeHost(overrides: Partial<ShellHost> = {}) {
  const spawned: { command: string; args: string[]; options: SpawnPtyOptions }[] = [];
  const stops: { token: string; started: boolean }[] = [];
  const world = {
    terminate: async () => true,
    terminated: 0,
    print: (_text: string) => {},
    exit: (_code: number) => {},
  };
  const host: ShellHost = {
    ...shellHost,
    portableWorker: () => false,
    user: () => ({ uid: 501, username: "dev", homedir: "/home/dev" }),
    geteuid: () => 501,
    spawnPty(command, args, options) {
      spawned.push({ command, args, options });
      const exits: ((event: PtyExitEvent) => void)[] = [];
      world.exit = (exitCode) => exits.forEach((callback) => callback({ exitCode }));
      const pty: PtyProcess = {
        pid: fakePid(1),
        onData: (callback) => ((world.print = callback), { dispose() {} }),
        onExit: (callback) => (exits.push(callback), { dispose() {} }),
        write() {},
        resize() {},
        kill() {},
        terminate: () => (world.terminated++, world.terminate()),
      };
      return pty;
    },
    async stopContainerRemoteShell(shell, started) {
      stops.push({ token: shell.token, started });
      return true;
    },
    ...overrides,
  };
  return { host, world, spawned, stops };
}
async function containerShell(overrides: Partial<ShellHost> = {}) {
  const fake = fakeHost(overrides);
  const target = await destination(storageWith(WORKSPACE_ENV), "env-1", fake.host);
  const shell = target.launch();
  const args = fake.spawned[0]!.args;
  const token = args[args.indexOf("run") + 1]!;
  return { ...fake, target, shell, token };
}

test("the host shell runs as the backend's own account with a minimal environment", async () => {
  const { host, spawned } = fakeHost();
  const target = await destination(storageWith(null), undefined, host);
  expect(target.scope).toBe("dev (uid 501) · host");
  await target.launch().ready;
  expect(spawned[0]).toMatchObject({ command: "/bin/sh", args: ["-i"] });
  expect(spawned[0]!.options.cwd).toBe("/home/dev");
  expect(Object.keys(spawned[0]!.options.env!).sort()).toEqual(
    ["HISTFILE", "HOME", "LANG", "LOGNAME", "PATH", "TERM", "USER"].sort(),
  );
});

test("root, a changed effective user and an unknown portable worker account are refused", async () => {
  const storage = storageWith(null);
  const as = (overrides: Partial<ShellHost>) =>
    destination(storage, undefined, fakeHost(overrides).host);
  const user = (uid: number, username: string) => () => ({ uid, username, homedir: "/" });
  await expect(as({ user: user(0, "root"), geteuid: () => 0 })).rejects.toThrow("non-root");
  await expect(as({ user: user(-1, "nobody"), geteuid: () => -1 })).rejects.toThrow("non-root");
  await expect(as({ geteuid: () => 0 })).rejects.toThrow("non-root");
  await expect(as({ geteuid: () => undefined })).rejects.toThrow("non-root");
  await expect(as({ portableWorker: () => true })).rejects.toThrow("portable worker account");
  const worker = await as({
    portableWorker: () => true,
    user: user(1000, "bun"),
    geteuid: () => 1000,
  });
  expect(worker.scope).toBe("bun (uid 1000) · portable worker");
});

test("a container shell runs only in the running container, as node under its supervisor", async () => {
  const { target, spawned, token } = await containerShell();
  expect(target).toMatchObject({
    containerId: CONTAINER,
    scope: "node (uid 1000) · container env-1 · /workspace",
  });
  const { command, args } = spawned[0]!;
  expect(command).toBe("docker");
  const program = args.indexOf(CONTAINER) + 1;
  expect(args.slice(program, program + 2)).toEqual(["/usr/bin/perl", "-e"]);
  expect(args.slice(program + 3, program + 6)).toEqual(["run", token, "1000"]);
  expect(args).not.toContain("--privileged");
  expect(token).toMatch(/^[0-9a-f-]+$/);
  for (const change of [
    { status: "stopped" },
    { environmentType: "local" },
    { containerId: null },
    { containerId: "--privileged" },
    { agentSettings: { executionPolicy: { approvals: "deny" } } },
  ])
    await expect(
      destination(storageWith({ ...WORKSPACE_ENV, ...change }), "env-1", fakeHost().host),
    ).rejects.toThrow();
  await expect(destination(storageWith(null), "env-1", fakeHost().host)).rejects.toThrow("running");
});

test("a container shell is ready only after its own line, and passes on only what follows", async () => {
  const { shell, world, token, stops } = await containerShell();
  let ready = false;
  void shell.ready.then(() => (ready = true));
  world.print("Warning from docker\r\norkestrator-remote-shell-ready someone-else\r\n");
  world.print(`orkestrator-remote-shell-ready ${token}\r`);
  await Promise.resolve();
  expect(ready).toBe(false);
  world.print("\nnode$ ");
  await shell.ready;
  let seen = "";
  shell.onData((text) => (seen += text));
  world.print("ls");
  expect(seen).toBe("node$ ls");
  expect(await shell.stop()).toBe(true);
  expect(stops).toEqual([{ token, started: true }]);
});

test("a docker exec that fails, stalls or floods never becomes an open shell", async () => {
  const failed = await containerShell();
  failed.world.print("OCI runtime exec failed\r\n");
  failed.world.exit(126);
  await expect(failed.shell.ready).rejects.toThrow("did not start");
  // The client has gone, which proves nothing about the container.
  expect(await failed.shell.stop()).toBe(true);
  expect(failed.world.terminated).toBe(0);
  expect(failed.stops).toEqual([{ token: failed.token, started: false }]);
  const stalled = await containerShell({ readyTimeoutMs: 1 });
  await expect(stalled.shell.ready).rejects.toThrow("did not start");
  const flooded = await containerShell();
  flooded.world.print("x".repeat(70_000));
  await expect(flooded.shell.ready).rejects.toThrow("did not start");
});

test("a stop is confirmed only when both the client and the container say so", async () => {
  const inside = await containerShell({ stopContainerRemoteShell: async () => false });
  expect(await inside.shell.stop()).toBe(false);
  const client = await containerShell();
  client.world.terminate = async () => false;
  expect(await client.shell.stop()).toBe(false);
  // The unkilled tree's root has gone. Its PID may be someone else's by now,
  // so it is neither signalled again nor taken as proof.
  client.world.exit(137);
  expect(await client.shell.stop()).toBe(false);
  expect(client.world.terminated).toBe(1);
});

test("no shell starts in a container that is being stopped", async () => {
  const { host, spawned } = fakeHost();
  const target = await destination(storageWith(WORKSPACE_ENV), "env-1", host);
  await withEnvironmentDraining(
    { beginDrain: () => () => undefined },
    "env-1",
    CONTAINER,
    async () => expect(() => target.launch()).toThrow(),
  );
  expect(spawned).toHaveLength(0);
});

import { afterEach, describe, expect, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { USER_COMMAND_OUTPUT_TAIL_CHARS } from "@orkestrator/protocol/user-commands";

import { HumanPromptRegistry } from "./human-prompt-registry.js";
import { spawnPty } from "./pty.js";
import { UserCommandService, type UserCommandHost } from "./user-commands.js";

/**
 * Real processes in a real PTY: the point is that output, input, exit and
 * cancel behave the way a terminal does.
 */

const services: UserCommandService[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const service of services.splice(0)) await service.shutdown();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function world(options: { fail?: string } = {}) {
  const cwd = mkdtempSync(path.join(tmpdir(), "user-commands-"));
  dirs.push(cwd);
  const prompts = new HumanPromptRegistry();
  const announced: string[] = [];
  const host: UserCommandHost = {
    prompts,
    announceDelayMs: 0,
    announce: (environmentId, tabId) => announced.push(`${environmentId}:${tabId}`),
    resolve: async () => {
      if (options.fail) throw new Error(options.fail);
      return {
        target: "worktree",
        cwd,
        spawn: (command) =>
          spawnPty("/bin/sh", ["-c", command], { cwd, cols: 120, rows: 40, coalesceMs: 0 }),
      };
    },
  };
  const service = new UserCommandService(host);
  services.push(service);
  return { service, prompts, announced, cwd };
}

// Polls a real PTY command's state until it reaches the expected one. There is
// no wall-clock deadline of its own: how long a loaded host takes to run the
// command is not what the tests assert, and the test's budget
// (tests/default-test-timeout.ts) is the hang watchdog.
async function until<T>(read: () => T, done: (value: T) => boolean): Promise<T> {
  for (;;) {
    const value = read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("running a user command", () => {
  test("runs in the workspace, streams output, and records the exit code", async () => {
    const { service, announced, cwd } = world();
    const started = await service.run({
      environmentId: "env",
      tabId: "tab",
      command: "pwd; exit 3",
    });
    expect(started).toMatchObject({ status: "running", command: "pwd; exit 3", cwd });
    const done = await until(
      () => service.get(started.id),
      (record) => record.status !== "running",
    );
    expect(done).toMatchObject({ status: "exited", exitCode: 3 });
    expect(done.output).toContain(path.basename(cwd));
    expect(done.endedAt).toBeString();
    expect(announced).toContain("env:tab");
    expect(service.list("env", "tab").map((record) => record.id)).toEqual([started.id]);
  });

  test("a tab whose workspace is unavailable is refused with the reason", async () => {
    const { service } = world({ fail: "Start the environment's container first." });
    await expect(
      service.run({ environmentId: "env", tabId: "tab", command: "ls" }),
    ).rejects.toThrow("container");
  });

  test("blank and oversized commands are refused", async () => {
    const { service } = world();
    await expect(service.run({ environmentId: "e", tabId: "t", command: "  " })).rejects.toThrow();
    await expect(
      service.run({ environmentId: "e", tabId: "t", command: "x".repeat(9_000) }),
    ).rejects.toThrow("too long");
  });
});

describe("interactive commands", () => {
  test("a sign-in prompt is published, answered with ENTER, and cleared on exit", async () => {
    const { service, prompts } = world();
    const script =
      "printf 'Login at:\\nhttps://www.npmjs.com/login?next=/login/cli/b4cc90fe-8f7e-465f-9d29-702dfda0a967\\nPress ENTER to open in the browser...'; read answer; echo done";
    const started = await service.run({ environmentId: "env", tabId: "tab", command: script });
    const waiting = await until(
      () => service.get(started.id),
      (record) => record.prompt !== undefined,
    );
    expect(waiting.prompt).toMatchObject({
      kind: "sign-in",
      url: "https://www.npmjs.com/login?next=/login/cli/b4cc90fe-8f7e-465f-9d29-702dfda0a967",
      wantsEnter: true,
    });
    expect(prompts.list({ environmentIds: ["env"] })).toEqual([
      expect.objectContaining({
        source: "user-command",
        userCommandId: started.id,
        tabId: "tab",
        command: script,
      }),
    ]);

    service.write(started.id, "");
    const done = await until(
      () => service.get(started.id),
      (record) => record.status !== "running",
    );
    expect(done.output).toContain("done");
    expect(done.prompt).toBeUndefined();
    expect(prompts.list()).toEqual([]);
  });

  test("a line of input reaches the command", async () => {
    const { service } = world();
    const started = await service.run({
      environmentId: "env",
      tabId: "tab",
      command: "printf 'Name: '; read name; echo \"hello $name\"",
    });
    await until(
      () => service.get(started.id),
      (record) => record.output.includes("Name:"),
    );
    service.write(started.id, "Ada");
    const done = await until(
      () => service.get(started.id),
      (record) => record.status !== "running",
    );
    expect(done.output).toContain("hello Ada");
  });

  test("cancel stops the whole command and clears its prompt", async () => {
    const { service, prompts } = world();
    const started = await service.run({
      environmentId: "env",
      tabId: "tab",
      command: "printf '[sudo] password for me: '; sleep 30",
    });
    await until(
      () => prompts.list(),
      (list) => list.length === 1,
    );
    const cancelled = await service.cancel(started.id);
    expect(cancelled.status).toBe("cancelled");
    expect(prompts.list()).toEqual([]);
    expect(() => service.write(started.id, "x")).toThrow("no longer running");
  });

  test("no more than four commands run at once in one tab", async () => {
    const { service } = world();
    for (let index = 0; index < 4; index += 1) {
      await service.run({ environmentId: "env", tabId: "tab", command: "sleep 30" });
    }
    await expect(
      service.run({ environmentId: "env", tabId: "tab", command: "sleep 30" }),
    ).rejects.toThrow("already starting or running");
    // Another tab is unaffected.
    await service.run({ environmentId: "env", tabId: "other", command: "true" });
    await service.terminateForEnvironment("env");
    expect(service.hasRunning("env")).toBe(false);
    expect(service.list("env", "tab")).toEqual([]);
  });
});

describe("telling the agent", () => {
  test("finished commands are offered once and committed only after dispatch", async () => {
    const { service } = world();
    const started = await service.run({ environmentId: "env", tabId: "tab", command: "echo hi" });
    await until(
      () => service.get(started.id),
      (record) => record.status === "exited",
    );
    const first = service.takeContext("env", "tab");
    expect(first.ids).toEqual([`${started.id}:${service.get(started.id).revision}`]);
    expect(first.block).toContain('"command":"echo hi"');
    // A refused dispatch never commits: the same block is offered again.
    expect(service.takeContext("env", "tab").ids).toEqual([
      `${started.id}:${service.get(started.id).revision}`,
    ]);
    service.markDelivered(first.ids, "req-1");
    expect(service.takeContext("env", "tab")).toEqual({ block: "", ids: [] });
    expect(service.get(started.id).context).toMatchObject({
      state: "delivered",
      requestId: "req-1",
    });
  });

  test("a command delivered while running is offered again with how it ended", async () => {
    const { service } = world();
    const started = await service.run({
      environmentId: "env",
      tabId: "tab",
      command: "read x; echo finished",
    });
    const running = service.takeContext("env", "tab");
    expect(running.block).toContain("still running");
    service.markDelivered(running.ids, "req-1");
    service.write(started.id, "");
    await until(
      () => service.get(started.id),
      (record) => record.status === "exited",
    );
    const final = service.takeContext("env", "tab");
    expect(final.ids).toEqual([`${started.id}:${service.get(started.id).revision}`]);
    expect(final.block).toContain("exit code 0");
    expect(final.block).toContain("finished");
  });
});

function controlledWorld() {
  const prompts = new HumanPromptRegistry();
  let resolveLaunch: () => Promise<import("./user-commands.js").UserCommandLaunch>;
  const processes: Array<{
    output: (text: string) => void;
    exit: (code: number) => void;
    termination: boolean | Error;
  }> = [];
  const launch: import("./user-commands.js").UserCommandLaunch = {
    target: "worktree",
    cwd: "/work",
    spawn() {
      let data = (_text: string) => {};
      let exit = (_event: { exitCode: number }) => {};
      const control = {
        output: (text: string) => data(text),
        exit: (code: number) => exit({ exitCode: code }),
        termination: true as boolean | Error,
      };
      processes.push(control);
      return {
        pid: fakePid(42),
        write() {},
        resize() {},
        kill() {},
        onData(callback) {
          data = callback;
          return { dispose() {} };
        },
        onExit(callback) {
          exit = callback;
          return { dispose() {} };
        },
        async terminate() {
          if (control.termination instanceof Error) throw control.termination;
          return control.termination;
        },
      };
    },
  };
  resolveLaunch = async () => launch;
  const service = new UserCommandService({
    prompts,
    announce() {},
    resolve: () => resolveLaunch(),
  });
  services.push(service);
  const run = (command = "echo test", tabId = "tab") =>
    service.run({ environmentId: "env", tabId, command });
  return {
    service,
    prompts,
    processes,
    launch,
    run,
    defer() {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      resolveLaunch = async () => {
        await gate;
        return launch;
      };
      return release;
    },
  };
}

describe("command lifecycle interleavings", () => {
  test("reserves all four slots before asynchronous resolution and releases failed reservations", async () => {
    const world = controlledWorld();
    const release = world.defer();
    const requests = Array.from({ length: 4 }, () => world.run());
    await expect(world.run()).rejects.toThrow("already starting or running");
    expect(world.service.hasRunning("env")).toBe(true);
    release();
    await Promise.all(requests);
    expect(world.processes).toHaveLength(4);
  });

  test("twenty unread commands impose admission refusal while retaining every pending result", async () => {
    const world = controlledWorld();
    for (let i = 0; i < 20; i++) {
      await world.run();
      world.processes.at(-1)!.output("x".repeat(70000));
      world.processes.at(-1)!.exit(0);
    }
    for (let i = 0; i < 10; i++) await expect(world.run()).rejects.toThrow("twenty unread");
    expect(world.service.list("env", "tab")).toHaveLength(20);
    expect(world.service.list("env", "tab").every((record) => record.output.length <= 65536)).toBe(
      true,
    );
    let delivered = 0;
    for (let batch = 0; batch < 20 && world.service.takeContext("env", "tab").ids.length; batch++) {
      const context = world.service.takeContext("env", "tab");
      expect(context.block.length).toBeLessThanOrEqual(24576);
      delivered += context.ids.length;
      world.service.markDelivered(context.ids, "request");
    }
    expect(delivered).toBe(20);
    await world.run();
    expect(world.service.list("env", "tab")).toHaveLength(20);
  });

  test("completion and output revisions between snapshot and acknowledgment remain pending", async () => {
    const world = controlledWorld();
    const record = await world.run();
    const snapshot = world.service.takeContext("env", "tab");
    world.processes[0]!.output("final output");
    world.processes[0]!.exit(7);
    world.service.markDelivered(snapshot.ids, "request");
    const final = world.service.takeContext("env", "tab");
    expect(final.ids).toHaveLength(1);
    expect(final.block).toContain("final output");
    expect(final.block).toContain("exit code 7");
    expect(world.service.get(record.id).context.state).toBe("pending");
  });

  for (const failure of [false, new Error("termination failed")]) {
    test(`unconfirmed termination (${String(failure)}) stays tracked and retryable`, async () => {
      const world = controlledWorld();
      const record = await world.run();
      world.processes[0]!.output("Password: ");
      world.processes[0]!.termination = failure;
      await expect(world.service.cancel(record.id)).rejects.toThrow("could not be confirmed");
      world.processes[0]!.exit(0); // host child gone; descendants still unconfirmed
      expect(world.service.hasRunning("env")).toBe(true);
      expect(world.prompts.list()).toHaveLength(1);
      await expect(world.service.terminateForEnvironment("env")).rejects.toThrow();
      expect(world.service.get(record.id).status).toBe("running");
      // The failed cleanup released its temporary admission block: later
      // commands still start without a second restart.
      const next = await world.run("echo after");
      expect(next.status).toBe("running");
      world.processes[1]!.exit(0);
      world.processes[0]!.termination = true;
      await world.service.terminateForEnvironment("env");
      expect(world.prompts.list()).toEqual([]);
      expect(world.service.hasRunning("env")).toBe(false);
    });
  }

  for (const operation of ["environment", "tab", "shutdown"] as const) {
    test(`deferred launch cannot spawn after ${operation} cleanup`, async () => {
      const world = controlledWorld();
      const release = world.defer();
      const pending = world.run();
      const refused = pending.catch((error: Error) => error);
      if (operation === "environment") await world.service.terminateForEnvironment("env");
      else if (operation === "tab") await world.service.terminateForTab("env", "tab");
      else await world.service.shutdown();
      release();
      expect(await refused).toBeInstanceOf(Error);
      expect(world.processes).toHaveLength(0);
    });
  }

  test("closing a tab terminates only its commands and clears every prompt it owns", async () => {
    const world = controlledWorld();
    await world.run();
    await world.run("echo other", "other");
    world.processes[0]!.output("Password: ");
    world.processes[1]!.output("Password: ");
    await world.service.terminateForTab("env", "tab");
    expect(world.service.list("env", "tab")).toEqual([]);
    expect(world.service.list("env", "other")[0]?.status).toBe("running");
    expect(world.prompts.list().map((entry) => entry.tabId)).toEqual(["other"]);
  });
});

test("owner admission stays closed after command cleanup until the close is persisted", async () => {
  const world = controlledWorld();
  await world.run();
  const release = world.service.beginOwnerClose("env", "tab");
  try {
    await world.service.terminateForTab("env", "tab");
    await expect(world.run()).rejects.toThrow("closing or unavailable");
    await world.run("echo other", "other");
  } finally {
    release();
  }
  await world.run();
});

describe("terminal redraws in command output", () => {
  const E = "\u001b";
  const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

  test("a spinner redraws in place while the command runs, split across chunks", async () => {
    const world = controlledWorld();
    const record = await world.run("bunx npm login");
    const pty = world.processes[0]!;
    const seen: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      // npm's spinner: column 1, clear to end, frame. Each redraw is split
      // in the middle of its escape sequences, as PTY reads can be.
      pty.output(`${E}[1`);
      pty.output(`G${E}[`);
      pty.output(`0K${FRAMES[i % FRAMES.length]}`);
      seen.push(world.service.get(record.id).output);
    }
    expect(seen).toEqual(Array.from({ length: 12 }, (_, i) => FRAMES[i % FRAMES.length]!));
    pty.output(`${E}[1G${E}[0KLogin at:\r\n`);
    pty.output(`${E}[1G${E}[0K⠋${E}[1G${E}[0Khttps://www.npmjs.com/login?next=/login/cli/abc\r\n`);
    pty.output("Press ENTER to open in the browser...");
    expect(world.service.get(record.id).output).toBe(
      "Login at:\nhttps://www.npmjs.com/login?next=/login/cli/abc\nPress ENTER to open in the browser...",
    );
    expect(world.service.get(record.id).prompt).toMatchObject({
      kind: "sign-in",
      url: "https://www.npmjs.com/login?next=/login/cli/abc",
      wantsEnter: true,
    });
    pty.exit(0);
  });

  test("cursor padding beyond the display bound is truncated even when raw output fits", async () => {
    const world = controlledWorld();
    const record = await world.run("padding");
    const raw = "x\n".repeat(32000) + `${E}[4096CX`;
    expect(raw.length).toBeLessThan(USER_COMMAND_OUTPUT_TAIL_CHARS);
    world.processes[0]!.output(raw);
    const snapshot = world.service.get(record.id);
    expect(snapshot.output.length).toBe(USER_COMMAND_OUTPUT_TAIL_CHARS);
    expect(snapshot.outputTruncated).toBe(true);
    expect(snapshot.output.endsWith(" ".repeat(4096) + "X")).toBe(true);
    world.processes[0]!.exit(0);
    expect(world.service.list("env", "tab")[0]).toMatchObject({
      output: snapshot.output,
      outputTruncated: true,
      status: "exited",
    });
  });

  test("output beyond the tail bound is truncated and still redraws in place", async () => {
    const world = controlledWorld();
    const record = await world.run("noisy");
    const pty = world.processes[0]!;
    const line = `${"x".repeat(99)}\r\n`;
    for (let i = 0; i < (USER_COMMAND_OUTPUT_TAIL_CHARS / line.length) * 2; i += 1)
      pty.output(line);
    pty.output(`⠋${E}[1G${E}[0K⠙${E}[1G${E}[0Kdone`);
    const snapshot = world.service.get(record.id);
    expect(snapshot.outputTruncated).toBe(true);
    expect(snapshot.output.length).toBeLessThanOrEqual(USER_COMMAND_OUTPUT_TAIL_CHARS);
    expect(snapshot.output.endsWith(`${"x".repeat(99)}\ndone`)).toBe(true);
    pty.exit(0);
  });
});

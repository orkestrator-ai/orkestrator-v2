import { expect, spyOn, test } from "bun:test";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { flushMicrotasks } from "@orkestrator/protocol/testing/manual-clock";
import { installControlledTimeout } from "../../../tests/helpers/controlled-timeout";
import * as captureFiles from "@orkestrator/protocol/node/command-capture";
import { fstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { CliDriver, captureUntilObserving, runCommand, RunManifest } from "../scenarios/harness.js";

/**
 * The scenario `client-exit` interrupts a `--wait` client only once it says it
 * is observing (flake 9869), never on a timer.
 */

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

test("signals once when the observing record arrives, even split across chunks", async () => {
  let signals = 0;
  const record = JSON.stringify({
    type: "observing",
    action: "environment.start",
    operationId: "op-1",
  });
  const captured = await captureUntilObserving(
    streamOf(["warning: slow\n", record.slice(0, 10), `${record.slice(10)}\n`, `${record}\n`]),
    () => {
      signals += 1;
    },
  );
  expect(signals).toBe(1);
  expect(captured).toBe(`warning: slow\n${record}\n${record}\n`);
});

test("never signals when the client exits before observing", async () => {
  let signals = 0;
  const captured = await captureUntilObserving(
    streamOf(['{"type":"other"}\n', "{not json\n", "error [busy]: try later\n"]),
    () => {
      signals += 1;
    },
  );
  expect(signals).toBe(0);
  expect(captured).toContain("error [busy]");
});

test("missing JSON reports the client exit and signal", async () => {
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    pid: fakePid(1),
    exitCode: null,
    signalCode: "SIGKILL",
    exited: Promise.resolve(137),
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    const cli = new CliDriver("empty output", {}, new RunManifest(null));
    await expect(cli.run(["--json", "project", "add"], { stage: "project add" })).rejects.toThrow(
      "[project add] JSON mode printed 0 lines on stdout (exit 137, signal SIGKILL)",
    );
  } finally {
    spawn.mockRestore();
  }
});

test("a command whose child never settles fails as its own stage", async () => {
  const deadline = installControlledTimeout(60_000, { label: "command deadline" });
  const clock = installControlledTimeout(60_000 + 5_000, { label: "unsettled command" });
  const kills: unknown[] = [];
  // Flake 1001: Bun never saw the child exit, so nothing here ever settles.
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    pid: fakePid(1),
    exitCode: null,
    signalCode: null,
    stdout: streamOf(["{}"]),
    stderr: new ReadableStream(),
    exited: new Promise(() => undefined),
    kill: (signal: unknown) => kills.push(signal),
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    const cli = new CliDriver("stuck", {}, new RunManifest(null), 60_000);
    const run = cli.run(["project", "add"], { stage: "project add" });
    const failure = run.catch((error: Error) => error.message);
    // Output is captured in files read after the exit, so only the exit is
    // waited on and blamed; the mock's streams are never read.
    await flushMicrotasks();
    expect(kills).toEqual([]);
    expect(deadline.advance()).toBe(1);
    expect(kills).toEqual(["SIGKILL"]);
    clock.advance();
    expect(await failure).toBe(
      `[project add] pid ${fakePid(1)} did not settle (exit open; exitCode null, signal null)`,
    );
    expect(kills).toEqual(["SIGKILL"]);
  } finally {
    spawn.mockRestore();
    clock.restore();
    deadline.restore();
  }
});

test("a piped stderr capture error kills the child and stays the failure cause", async () => {
  // Only a run that watches for the `observing` record still reads a pipe.
  const captureError = new Error("stderr capture failed");
  const stderr = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(captureError);
    },
  });
  const exit = Promise.withResolvers<number>();
  const kills: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    pid: fakePid(1),
    exitCode: null,
    signalCode: null,
    stdout: undefined,
    stderr,
    exited: exit.promise,
    kill: (signal: unknown) => {
      kills.push(signal);
      exit.resolve(137);
    },
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    const cli = new CliDriver("broken pipe", {}, new RunManifest(null), 60_000);
    await expect(
      cli.run(["environment", "start", "env", "--wait", "ready"], {
        stage: "start --wait",
        signalWhenObserving: "SIGINT",
      }),
    ).rejects.toBe(captureError);
    expect(kills).toEqual(["SIGKILL"]);
  } finally {
    spawn.mockRestore();
  }
});

test("a spent scenario budget refuses the next command before it starts", async () => {
  const spawn = spyOn(Bun, "spawn");
  try {
    const cli = new CliDriver("budget", {}, new RunManifest(null), 60_000, () => 10_000);
    cli.stopCommandsAt(10_000);
    await expect(cli.run(["project", "list"], { stage: "cleanup project" })).rejects.toThrow(
      "[cleanup project] not started: the scenario's command budget is spent",
    );
    expect(spawn).not.toHaveBeenCalled();
  } finally {
    spawn.mockRestore();
  }
});

test("a scenario budget shorter than the command's limit kills the command at the budget", async () => {
  // Flake 1001: a stage's own 60 s limit plus cleanup and the backend's stop
  // outran the 120 s test timeout, so CI named no stage.
  const budget = installControlledTimeout(20_000, { label: "scenario budget" });
  const unsettled = installControlledTimeout(20_000 + 5_000, { label: "unsettled command" });
  const exit = Promise.withResolvers<number>();
  const kills: unknown[] = [];
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    pid: fakePid(1),
    exitCode: null,
    signalCode: null,
    stdout: streamOf([]),
    stderr: streamOf([]),
    exited: exit.promise,
    kill: (signal: unknown) => {
      kills.push(signal);
      exit.resolve(137);
    },
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    const manifest = new RunManifest(null);
    const cli = new CliDriver("budget", {}, manifest, 60_000, () => 1_000);
    cli.stopCommandsAt(21_000);
    const run = cli.run(["--json", "environment", "delete", "env-1"], {
      stage: "delete",
      expectCode: 0,
    });
    const failure = run.catch((error: Error) => error.message);
    await flushMicrotasks();
    expect(kills).toEqual([]);
    expect(budget.advance()).toBe(1);
    expect(kills).toEqual(["SIGKILL"]);
    expect(await failure).toStartWith(
      "[delete] killed at its 20000 ms limit (exit 137, signal null)",
    );
    expect(manifest.entries).toMatchObject([{ stage: "delete", code: 137 }]);
  } finally {
    spawn.mockRestore();
    unsettled.restore();
    budget.restore();
  }
});

test("a helper command settles at its own exit while a descendant still holds its output", async () => {
  // Output goes to files read after the exit, so nothing waits for an
  // end-of-stream that a lost event or a lingering descendant can withhold.
  // The descendant lives until the test removes its directory, or three minutes.
  const directory = await mkdtemp(path.join(os.tmpdir(), "ork-cli-harness-capture-"));
  try {
    const result = await runCommand([
      "sh",
      "-c",
      'printf out; printf err >&2; (n=0; while [ -d "$0" ] && [ "$n" -lt 3600 ]; do n=$((n+1)); sleep 0.05; done) & exit 3',
      directory,
    ]);
    expect(result).toEqual({ code: 3, stdout: "out", stderr: "err" });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each(["helper", "CLI"] as const)(
  "a %s closes stdout if opening stderr fails",
  async (kind) => {
    const first = captureFiles.openCaptureFile();
    const open = spyOn(captureFiles, "openCaptureFile")
      .mockReturnValueOnce(first)
      .mockImplementation(() => {
        throw new Error("injected stderr capture failure");
      });
    const spawn = spyOn(Bun, "spawn");
    try {
      const cli = new CliDriver("capture failure", {}, new RunManifest(null));
      const run =
        kind === "helper"
          ? runCommand(["true"])
          : cli.run(["project", "list"], { stage: "list projects" });
      const failure = await run.catch((error: unknown) => error);
      expect(failure).toEqual(new Error("injected stderr capture failure"));
      expect(open).toHaveBeenCalledTimes(2);
      expect(spawn).not.toHaveBeenCalled();
      expect(() => fstatSync(first)).toThrow("EBADF");
    } finally {
      spawn.mockRestore();
      open.mockRestore();
    }
  },
);

test("helper output capture returns only the last 4 MiB", async () => {
  const cap = 4 * 1024 * 1024;
  const result = await runCommand([
    process.execPath,
    "--eval",
    `const output = Buffer.alloc(${cap + 6}, 120);
     output.write("prefix");
     output.write("tail", output.length - 4);
     require("node:fs").writeFileSync(1, output);`,
  ]);
  expect(result.code).toBe(0);
  expect(result.stdout.length).toBe(cap);
  expect(result.stdout).toStartWith("x");
  expect(result.stdout).toEndWith("tail");
});

test("a fixture git helper that never reports exit is bounded after SIGKILL", async () => {
  const deadline = installControlledTimeout(500, { label: "fixture git deadline" });
  const watchdog = installControlledTimeout(5_500, { label: "fixture git settle deadline" });
  const kills: string[] = [];
  const spawn = spyOn(Bun, "spawn").mockReturnValue({
    pid: fakePid(1),
    exitCode: null,
    signalCode: null,
    exited: new Promise(() => undefined),
    kill: (signal: string) => kills.push(signal),
  } as unknown as ReturnType<typeof Bun.spawn>);
  try {
    const cli = new CliDriver("fixture budget", {}, new RunManifest(null), 60_000, () => 1_000);
    cli.stopCommandsAt(1_500);
    const failure = cli.runFixtureGit(["init"]).catch((error: Error) => error.message);
    expect(deadline.advance()).toBe(1);
    expect(kills).toEqual(["SIGKILL"]);
    expect(watchdog.advance()).toBe(1);
    expect(await failure).toBe("[fixture git init] did not settle after its 500 ms limit");
  } finally {
    spawn.mockRestore();
    watchdog.restore();
    deadline.restore();
  }
});

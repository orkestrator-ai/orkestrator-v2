import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import * as shell from "./core/shell.js";
import { commandOutput } from "./ssh-agent-socket.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function fakeCommand(body: string): Promise<string> {
  const directory = await fs.mkdtemp(path.join(tmpdir(), "ork-ssh-agent-command-"));
  directories.push(directory);
  const command = path.join(directory, "fake");
  await fs.writeFile(command, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return command;
}

describe("commandOutput", () => {
  test("returns trimmed stdout", async () => {
    // Exercise normalization independently of process scheduling. The timeout
    // and output-limit cases below still run real commands.
    const run = spyOn(shell, "runCommand").mockResolvedValue({
      stdout: " /tmp/agent.sock\n",
      stderr: "",
    });
    try {
      expect(await commandOutput("probe", ["socket"])).toBe("/tmp/agent.sock");
      expect(run).toHaveBeenCalledWith("probe", ["socket"], {
        timeoutMs: 3_000,
        maxOutputBytes: 256 * 1024,
      });
    } finally {
      run.mockRestore();
    }
  });

  test("a real command's stdout reaches the caller trimmed", async () => {
    // The same success path through a real subprocess. The explicit deadline is
    // only an upper bound for a command that exits at once: the default three
    // seconds is what a busy host missed (flake 10331), and the default limits
    // are pinned by the test above.
    const command = await fakeCommand("printf ' %s\\n' \"$1\"");
    expect(await commandOutput(command, ["/tmp/agent.sock"], { timeoutMs: 20_000 })).toBe(
      "/tmp/agent.sock",
    );
  }, 25_000);

  test("empty output is no answer", async () => {
    expect(await commandOutput(await fakeCommand("exit 0"), [])).toBeUndefined();
  });

  test("a failing command is no answer, even with output", async () => {
    expect(await commandOutput(await fakeCommand("echo partial; exit 1"), [])).toBeUndefined();
  });

  test("a missing command is no answer", async () => {
    expect(await commandOutput("ork-no-such-command-6060", [])).toBeUndefined();
  });

  test("a command past its timeout is no answer, even with output", async () => {
    const command = await fakeCommand("echo partial; exec sleep 30");
    expect(await commandOutput(command, [], { timeoutMs: 100 })).toBeUndefined();
  });

  test("output past its limit is no answer rather than a cut path", async () => {
    const command = await fakeCommand("printf /tmp/agent.sock");
    expect(await commandOutput(command, [], { maxOutputBytes: 4 })).toBeUndefined();
  });
});

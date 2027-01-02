import { expect, test } from "bun:test";
import { runCommand } from "./shell.js";
import { mergeBaseRerunExec } from "./validation-merge-base-process.js";

const exec = mergeBaseRerunExec(
  async (command, args, timeoutMs, env) =>
    (await runCommand(command, args, { timeoutMs, env })).stdout,
  { bun: process.execPath, env: process.env },
);

test("a step keeps its exit code when what it started ends just after it", async () => {
  expect(await exec("echo done; sleep 0.3 & exit 3", [], 20_000)).toMatchObject({
    exitCode: 3,
    output: "done\n",
    timedOut: false,
    quiescent: true,
    signal: null,
    leftovers: false,
  });
}, 30_000);

test("a step that leaves a process running is stopped and has no exit code", async () => {
  expect(await exec("sleep 60 & exit 0", [], 20_000)).toMatchObject({
    exitCode: null,
    timedOut: false,
    quiescent: true,
    signal: null,
    leftovers: true,
  });
}, 30_000);

test("a step ended by a signal says which one", async () => {
  expect(await exec("kill -TERM $$", [], 20_000)).toMatchObject({
    exitCode: null,
    timedOut: false,
    quiescent: true,
    signal: "SIGTERM",
    leftovers: false,
  });
}, 30_000);

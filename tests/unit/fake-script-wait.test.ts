import { afterEach, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { waitForFileScript } from "../helpers/fake-script-wait";

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Starts `body` as a fake executable would be, and returns once it is running. */
async function startFake(body: (release: string) => string) {
  const root = mkdtempSync(path.join(tmpdir(), "fake-script-wait-"));
  roots.push(root);
  const release = path.join(root, "release");
  const started = path.join(root, "started");
  const script = path.join(root, "fake");
  writeFileSync(
    script,
    `#!/bin/sh\n: > ${JSON.stringify(started)}\n${body(JSON.stringify(release))}\n`,
    { mode: 0o755 },
  );
  const child = spawn(script, [], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  // `close` also waits for a background part of the script that holds stdout.
  const closed = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
  while (!existsSync(started)) await Bun.sleep(5);
  return { root, release, child, closed };
}

test("goes on once the file is written", async () => {
  const fake = await startFake((release) => `${waitForFileScript(release)}\necho released`);
  expect(fake.child.exitCode).toBeNull();
  writeFileSync(fake.release, "release");
  expect(await fake.closed).toEqual({ code: 0, output: "released\n" });
});

test("ends by itself when its folder is removed before the file is written", async () => {
  const fake = await startFake((release) => `${waitForFileScript(release)}\necho released`);
  expect(fake.child.exitCode).toBeNull();
  rmSync(fake.root, { recursive: true, force: true });
  expect(await fake.closed).toEqual({ code: 1, output: "" });
});

test("a wait left in the background by a trap ends with the folder too", async () => {
  const fake = await startFake(
    (release) => `trap '(${waitForFileScript(release)}; echo released) & exit 0' TERM
kill -TERM $$`,
  );
  await new Promise<void>((resolve) => {
    if (fake.child.exitCode !== null) resolve();
    else fake.child.once("exit", () => resolve());
  });
  rmSync(fake.root, { recursive: true, force: true });
  expect(await fake.closed).toEqual({ code: 0, output: "" });
});

test("gives up after its number of looks when nothing removes the folder", async () => {
  const fake = await startFake((release) => `${waitForFileScript(release, 3)}\necho released`);
  expect(await fake.closed).toEqual({ code: 1, output: "" });
  expect(existsSync(fake.root)).toBe(true);
});

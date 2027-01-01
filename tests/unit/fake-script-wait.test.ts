import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Readable } from "node:stream";
import {
  shellWord,
  waitForFileCommand,
  waitForFileScript,
  waitForFileSource,
} from "../helpers/fake-script-wait";

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Below the test's own budget, so a fake that never starts is named as such. */
const START_LIMIT_MS = 30_000;

/**
 * Starts `body` as a fake executable would be, and returns once it is running.
 * Rejects when the fake cannot be started or ends first. `beforeStart` runs
 * ahead of the line that reports the start.
 */
async function startFake(body: (release: string) => string, beforeStart = ":") {
  const root = mkdtempSync(path.join(tmpdir(), "fake-script-wait-"));
  roots.push(root);
  const release = path.join(root, "release");
  const started = path.join(root, "started");
  const script = path.join(root, "fake");
  writeFileSync(
    script,
    `#!/bin/sh\n${beforeStart}\n: > ${shellWord(started)}\n${body(shellWord(release))}\n`,
    { mode: 0o755 },
  );
  return watch(root, spawn(script, [], { stdio: ["ignore", "pipe", "ignore"] }));
}

/** Returns once the fake `child` has written `started` in `root`, or rejects as `startFake` does. */
async function watch(root: string, child: ChildProcessByStdio<null, Readable, null>) {
  const release = path.join(root, "release");
  const started = path.join(root, "started");
  children.push(child);
  let output = "";
  child.stdout.on("data", (chunk) => (output += String(chunk)));
  // `close` also waits for a background part of the script that holds stdout.
  const closed = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, output }));
  });
  let ended = false;
  const markEnded = () => {
    ended = true;
  };
  // Also handles a spawn error that comes before the caller has `closed`.
  closed.then(markEnded, markEnded);
  const deadline = Date.now() + START_LIMIT_MS;
  // The file is looked for first: a short fake may have started and ended
  // between two looks.
  while (!existsSync(started)) {
    if (ended) {
      const { code } = await closed;
      throw new Error(`The fake ended with status ${code} before it started`);
    }
    if (Date.now() >= deadline) throw new Error("The fake did not start in time");
    await Bun.sleep(5);
  }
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
    // Double-quoted, as the trap itself is in single quotes.
    () => `trap '(${waitForFileScript('"$0.release"')}; echo released) & exit 0' TERM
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

test("a fake that ends before it starts is reported at once", async () => {
  await expect(startFake(() => "echo started", "exit 3")).rejects.toThrow(
    "The fake ended with status 3 before it started",
  );
});

test("a path with characters the shell would expand still releases both shell forms", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "fake-script-wait-$HOME `echo x` $(echo y) it's-"));
  roots.push(root);
  const script = path.join(root, "fake");
  const release = path.join(root, "release");
  writeFileSync(
    script,
    `#!/bin/sh
: > ${shellWord(path.join(root, "started"))}
${waitForFileScript(shellWord(release))}
${waitForFileCommand(shellWord(`${release}-2`), shellWord(root))}
echo released
`,
    { mode: 0o755 },
  );
  const fake = await watch(root, spawn(script, [], { stdio: ["ignore", "pipe", "ignore"] }));
  writeFileSync(release, "release");
  writeFileSync(`${release}-2`, "release");
  expect(await fake.closed).toEqual({ code: 0, output: "released\n" });
});

// The other two forms, each with the folder as its working directory.
const inline = {
  "a command": (root: string, limit?: number) =>
    spawn(
      "sh",
      ["-c", `: > started; ${waitForFileCommand("release", '"$PWD"', limit)}; echo released`],
      {
        cwd: root,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ),
  JavaScript: (root: string, limit?: number) =>
    spawn(
      process.execPath,
      [
        "-e",
        `await Bun.write("started", "");
        ${waitForFileSource(JSON.stringify(path.join(root, "release")), limit)}
        console.log("released");`,
      ],
      { cwd: root, stdio: ["ignore", "pipe", "ignore"] },
    ),
};

describe.each(Object.entries(inline))("%s", (_, start) => {
  async function startInline(limit?: number) {
    const root = mkdtempSync(path.join(tmpdir(), "fake-script-wait-"));
    roots.push(root);
    return watch(root, start(root, limit));
  }

  test("goes on once the file is written", async () => {
    const fake = await startInline();
    expect(fake.child.exitCode).toBeNull();
    writeFileSync(fake.release, "release");
    expect(await fake.closed).toEqual({ code: 0, output: "released\n" });
  });

  test("ends by itself when its folder is removed before the file is written", async () => {
    const fake = await startInline();
    expect(fake.child.exitCode).toBeNull();
    rmSync(fake.root, { recursive: true, force: true });
    expect(await fake.closed).toEqual({ code: 1, output: "" });
  });

  test("gives up at its limit when nothing removes the folder", async () => {
    const fake = await startInline(3);
    expect(await fake.closed).toEqual({ code: 1, output: "" });
    expect(existsSync(fake.root)).toBe(true);
  });
});

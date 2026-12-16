/**
 * The held-dispatch handshake's failure paths. The SIGKILL recovery test in
 * `service-recovery.test.ts` only reaches the success path, so these force a
 * fixture that never becomes ready, one that stalls after ready, and one that
 * exits early, and check which budget fires and that the child is reaped.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import { DEFAULT_TEST_TIMEOUT_MS } from "../../../../../tests/default-test-timeout.js";
import {
  HELD_DISPATCH_DISPATCH_TIMEOUT_MESSAGE,
  HELD_DISPATCH_EARLY_EXIT_MESSAGE,
  HELD_DISPATCH_STARTUP_TIMEOUT_MESSAGE,
  waitForHeldDispatch,
} from "./held-dispatch-handshake-test-support.js";

// The preload's default reaches only the first file of a non-isolated run.
setDefaultTimeout(DEFAULT_TEST_TIMEOUT_MS);

/** A child whose output and exit the test controls chunk by chunk. */
function scriptedChild() {
  const emitter = new EventEmitter();
  const stdout = new PassThrough();
  return Object.assign(emitter, { stdout });
}

/** A budget no healthy host reaches; the test settles on an explicit signal first. */
const NEVER_MS = 30_000;

const spawned: ChildProcess[] = [];

afterEach(() => {
  for (const child of spawned.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

/** A real Bun child running `script`, with the recovery test's reap path. */
function spawnFixture(script: string) {
  const child = spawn(process.execPath, ["-e", script], {
    // Bun reads bunfig.toml and .env from its working directory.
    cwd: tmpdir(),
    stdio: ["ignore", "pipe", "ignore"],
  });
  spawned.push(child);
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  void exited.catch(() => undefined);
  const reap = async () => {
    child.stdout!.destroy();
    child.kill("SIGKILL");
    return exited;
  };
  return { child, reap };
}

const KEEP_ALIVE = "setInterval(() => {}, 1_000);";

describe("waitForHeldDispatch", () => {
  test("resolves when both markers arrive in one chunk", async () => {
    const child = scriptedChild();
    const held = waitForHeldDispatch(child, { startupMs: NEVER_MS, dispatchMs: NEVER_MS });
    child.stdout.write("dispatch-ready\ndispatch-held\n");
    await held;
  });

  test("resolves when the markers span chunks", async () => {
    const child = scriptedChild();
    const held = waitForHeldDispatch(child, { startupMs: NEVER_MS, dispatchMs: NEVER_MS });
    for (const chunk of ["dispatch-re", "ady\ndisp", "atch-he", "ld\n"]) child.stdout.write(chunk);
    await held;
  });

  test("a held marker before ready does not count", async () => {
    const child = scriptedChild();
    const held = waitForHeldDispatch(child, { startupMs: 50, dispatchMs: NEVER_MS });
    child.stdout.write("dispatch-held\n");
    await expect(held).rejects.toThrow(HELD_DISPATCH_STARTUP_TIMEOUT_MESSAGE);
  });

  test("an exit before the held marker rejects", async () => {
    const child = scriptedChild();
    const held = waitForHeldDispatch(child, { startupMs: NEVER_MS, dispatchMs: NEVER_MS });
    child.stdout.write("dispatch-ready\n");
    child.emit("exit", 1, null);
    await expect(held).rejects.toThrow(HELD_DISPATCH_EARLY_EXIT_MESSAGE);
  });

  test("a spawn error rejects with that error", async () => {
    const child = scriptedChild();
    const held = waitForHeldDispatch(child, { startupMs: NEVER_MS, dispatchMs: NEVER_MS });
    child.emit("error", new Error("spawn failed"));
    await expect(held).rejects.toThrow("spawn failed");
  });

  test("a fixture that never becomes ready hits the startup budget and is reaped", async () => {
    const { child, reap } = spawnFixture(KEEP_ALIVE);
    await expect(
      waitForHeldDispatch(child, { startupMs: 100, dispatchMs: NEVER_MS }),
    ).rejects.toThrow(HELD_DISPATCH_STARTUP_TIMEOUT_MESSAGE);
    expect(await reap()).toEqual({ code: null, signal: "SIGKILL" });
  });

  test("a fixture that stalls after ready hits the dispatch budget and is reaped", async () => {
    const { child, reap } = spawnFixture(
      `process.stdout.write("dispatch-ready\\n"); ${KEEP_ALIVE}`,
    );
    // The startup budget cannot fire first: the child is ready long before it.
    await expect(
      waitForHeldDispatch(child, { startupMs: NEVER_MS, dispatchMs: 100 }),
    ).rejects.toThrow(HELD_DISPATCH_DISPATCH_TIMEOUT_MESSAGE);
    expect(await reap()).toEqual({ code: null, signal: "SIGKILL" });
  });
});

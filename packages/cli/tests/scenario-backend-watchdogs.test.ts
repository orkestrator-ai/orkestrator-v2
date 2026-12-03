import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { BACKEND_INSTANCE_DESCRIPTOR_TYPE } from "@orkestrator/protocol/backend-instance";
import { fakePid } from "@orkestrator/protocol/testing/fake-pids";
import { ManualClock } from "@orkestrator/protocol/testing/manual-clock";
import { ScenarioFailure, startIsolatedBackend } from "../scenarios/harness.js";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type SpawnBackend = NonNullable<NonNullable<Parameters<typeof startIsolatedBackend>[1]>["spawn"]>;

async function backendFixture(ready: boolean) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ork-backend-watchdog-"));
  roots.push(root);
  const dataDir = path.join(root, "data");
  const pid = fakePid(1);
  if (ready) {
    await mkdir(dataDir);
    await writeFile(
      path.join(dataDir, "backend-instance.json"),
      JSON.stringify({
        version: 1,
        type: BACKEND_INSTANCE_DESCRIPTOR_TYPE,
        installationId: "fixture",
        generation: "fixture",
        pid,
        startedAt: new Date().toISOString(),
        url: "http://127.0.0.1:1",
        authFile: path.join(dataDir, "auth"),
        dataDir,
        appVersion: "test",
        publicApiSchemaVersion: 1,
      }),
    );
  }
  const clock = new ManualClock();
  const spawned = Promise.withResolvers<void>();
  const exit = Promise.withResolvers<number>();
  const signals: string[] = [];
  const stdout = new ReadableStream<Uint8Array>({
    start(controller) {
      if (ready) {
        controller.enqueue(new TextEncoder().encode('{"type":"orkestrator-backend-ready"}\n'));
        controller.close();
      }
    },
  });
  const spawn: SpawnBackend = () => {
    spawned.resolve();
    return {
      stdout,
      pid,
      exitCode: null,
      signalCode: null,
      exited: exit.promise,
      kill(signal: string) {
        signals.push(signal);
      },
    } as ReturnType<SpawnBackend>;
  };
  const backend = startIsolatedBackend(
    { root, hostHome: root, hostEnv: {} },
    { spawn, timers: clock, now: () => clock.now() },
  );
  return { backend, clock, exit, pid, signals, spawned: spawned.promise, stdout };
}

test("a stalled backend ready read escalates and rejects at its own deadline", async () => {
  const { backend, clock, pid, signals, spawned, stdout } = await backendFixture(false);
  await Promise.race([spawned, backend]);
  expect(clock.pendingDelays()).toEqual([60_000, 65_000]);
  clock.advance(59_999);
  expect(signals).toEqual([]);
  clock.advance(1);
  expect(signals).toEqual(["SIGTERM"]);
  clock.advance(4_999);
  expect(clock.pendingDelays()).toEqual([1]);
  const rejected = backend.catch((error: unknown) => error);
  clock.advance(1);
  const error = await rejected;
  expect(error).toBeInstanceOf(ScenarioFailure);
  expect(error).toHaveProperty(
    "message",
    `Isolated backend pid ${pid} neither became ready nor closed stdout (exitCode null, signal null)`,
  );
  expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(clock.pendingCount()).toBe(0);
  expect(stdout.locked).toBe(false);
});

test.each([
  ["exit reported", true],
  ["missing exit notification", false],
] as const)("backend stop clears its timers after %s", async (_outcome, exits) => {
  const { backend, clock, exit, pid, signals } = await backendFixture(true);
  const started = await backend;
  expect(clock.pendingCount()).toBe(0);
  const stopping = started.stop();
  expect(signals).toEqual(["SIGTERM"]);
  expect(clock.pendingDelays()).toEqual([20_000, 25_000]);
  clock.advance(19_999);
  if (exits) {
    exit.resolve(0);
    expect(await stopping).toBe(0);
    expect(signals).toEqual(["SIGTERM"]);
  } else {
    expect(signals).toEqual(["SIGTERM"]);
    clock.advance(1);
    expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    clock.advance(4_999);
    expect(clock.pendingDelays()).toEqual([1]);
    const rejected = stopping.catch((error: unknown) => error);
    clock.advance(1);
    const error = await rejected;
    expect(error).toBeInstanceOf(ScenarioFailure);
    expect(error).toHaveProperty(
      "message",
      `Isolated backend pid ${pid} did not report an exit after SIGTERM and SIGKILL (exitCode null, signal null)`,
    );
  }
  expect(clock.pendingCount()).toBe(0);
});

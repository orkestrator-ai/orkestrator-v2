import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LIVE_CONTROL_PROXY_ENV,
  probeDiagnosis,
  runLiveControlProbe,
} from "./live-claude-control.live-fixture.js";

test("real SDK initialization fields and local model restrictions match bridge reads", async () => {
  const run = await runLiveControlProbe({ deadlineMs: 45_000 });
  expect(run.exitCode, run.diagnosis).toBe(0);
  expect(run.stdout).toContain("__LIVE_CONTROL_VERIFIED__");
}, 60_000);

test("a network that never answers is reported with the step it held up", async () => {
  // Accepts the CLI's connection and says nothing, as an unreachable API does.
  const sockets = new Set<Socket>();
  const connected = Promise.withResolvers<void>();
  const silent = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    connected.resolve();
  });
  silent.listen(0, "127.0.0.1");
  await once(silent, "listening");
  // The runner makes the probe's home under this directory.
  const temporary = await mkdtemp(join(tmpdir(), "live-control-test-"));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = temporary;
  try {
    const run = await runLiveControlProbe({
      deadlineMs: 45_000,
      env: {
        [LIVE_CONTROL_PROXY_ENV]: `http://127.0.0.1:${(silent.address() as AddressInfo).port}`,
      },
      // Stopped as the deadline stops it, once the CLI is waiting on the network.
      stopWhen: connected.promise,
    });
    expect(sockets.size, run.diagnosis).toBeGreaterThan(0);
    expect(run.exitCode).not.toBe(0);
    expect(run.diagnosis).toMatch(
      /^The probe was stopped after \d+ ms while waiting for the first Claude CLI to start/,
    );
    expect(run.diagnosis).toContain("api.anthropic.com");
    expect(await readdir(temporary), "the stopped probe's home is removed").toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(temporary, { recursive: true, force: true });
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
}, 60_000);

test("a probe that got past its first step is reported with the step it reached", () => {
  const fixture = join(import.meta.dir, "live-claude-control.live-fixture.ts");
  const probe = Bun.spawnSync([
    process.execPath,
    "-e",
    `const { reportStep } = await import(${JSON.stringify(fixture)});
     reportStep("the first CLI"); console.error("a warning"); reportStep("the second CLI");`,
  ]);
  const stderr = probe.stderr.toString();
  expect(stderr).toContain("the first CLI");
  expect(probeDiagnosis({ exitCode: 143, stderr, stoppedAfterMs: 45_000 })).toStartWith(
    "The probe was stopped after 45000 ms while waiting for the second CLI",
  );
  expect(probeDiagnosis({ exitCode: 1, stderr })).toStartWith(
    "The probe exited with code 1; its last step was the second CLI",
  );
});

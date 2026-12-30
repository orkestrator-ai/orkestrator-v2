import { expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { LIVE_CONTROL_PROXY_ENV, runLiveControlProbe } from "./live-claude-control.live-fixture.js";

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
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
  }
}, 60_000);

import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { Worker } from "node:worker_threads";
import { installSocketTypeOfServiceGuard } from "../../electron/socket-tos-guard";

// Run by socket-tos-guard.integration.test.ts under ELECTRON_RUN_AS_NODE; never
// import it, it runs on load. Whenever the run settles without an uncaught
// exception it prints one `socket-tos-guard-outcome <json>` line (the test
// parses that prefix). An unguarded runtime that still has the race instead
// dies on the uncaught `setTypeOfService` EINVAL (exit 1).
const OUTCOME_PREFIX = "socket-tos-guard-outcome";

type TosSocket = net.Socket & { setTypeOfService(tos: number): net.Socket };
const prototype = net.Socket.prototype as TosSocket;
const nativeSetter = prototype.setTypeOfService;
assert.equal(typeof nativeSetter, "function", "Electron must expose the native TOS setter");
const unused = new net.Socket() as TosSocket;
assert.equal(nativeSetter.call(unused, 0), unused);
assert.throws(() => nativeSetter.call(unused, 999), { code: "ERR_OUT_OF_RANGE" });

// Keep the peer in another thread: the client must receive the kernel RST
// while its JS connect callback is still running, before Node closes its handle.
// This reproduces the undici race without fabricating a setter error or errno.
//
// The peer resets when the setter asks it to, or else as soon as request bytes
// arrive. undici calls the setter before it writes anything, so the fallback
// never pre-empts the race; it only stops the request hanging on a runtime
// whose undici no longer calls the setter for a default request (Electron
// 45.4.1's bundled undici 7.30.2 skips it when no type of service was asked for).
const reset = new Int32Array(new SharedArrayBuffer(4));
const peer = new Worker(
  `
    const { parentPort, workerData } = require("node:worker_threads");
    const net = require("node:net");
    let socket;
    let requested = false;
    let done = false;
    function resetPeer() {
      if (done || !socket || !requested) return;
      done = true;
      socket.resetAndDestroy();
      Atomics.store(workerData, 0, 1);
      Atomics.notify(workerData, 0);
    }
    const server = net.createServer((accepted) => {
      socket = accepted;
      socket.on("error", () => {});
      socket.on("data", () => { requested = true; resetPeer(); });
      resetPeer();
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
    parentPort.on("message", () => { requested = true; resetPeer(); });
  `,
  { eval: true, execArgv: [], workerData: reset },
);

// Bounded well inside the parent's spawn timeout, so a request that neither
// crashes nor settles is reported as such instead of timing the spawn out.
const FETCH_TIMEOUT_MS = 5_000;

let setterCalls = 0;
let nativeFailures = 0;
const mode = process.argv[2];
try {
  assert.ok(mode === "guarded" || mode === "unguarded", `unknown mode ${mode}`);
  const [port] = await once(peer, "message");
  // Observe the real setter and synchronize the peer reset at undici's call.
  // The exception below is created by Electron's Node, including its syscall.
  prototype.setTypeOfService = function (tos: number) {
    setterCalls++;
    peer.postMessage("reset");
    assert.notEqual(Atomics.wait(reset, 0, 0, 5_000), "timed-out", "peer did not reset");
    try {
      return nativeSetter.call(this, tos);
    } catch (error) {
      nativeFailures++;
      assert.equal((error as NodeJS.ErrnoException).code, "EINVAL");
      assert.equal((error as NodeJS.ErrnoException).syscall, "setTypeOfService");
      throw error;
    }
  };
  if (mode === "guarded") {
    const observedSetter = prototype.setTypeOfService;
    installSocketTypeOfServiceGuard();
    assert.notEqual(prototype.setTypeOfService, observedSetter);
    const guardedSetter = prototype.setTypeOfService;
    installSocketTypeOfServiceGuard();
    assert.equal(prototype.setTypeOfService, guardedSetter);
  }
  // Do not intercept uncaughtException: an escaped socket-event error must
  // terminate this child, just as in the app. On an unguarded runtime that
  // still has the race this is where the process dies.
  let settled: "rejected" | "resolved" | "timed-out";
  try {
    await fetch(`http://127.0.0.1:${port}/reset`, {
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    settled = "resolved";
  } catch (error) {
    settled =
      error instanceof DOMException && error.name === "TimeoutError" ? "timed-out" : "rejected";
    if (settled === "rejected") assert.ok(error instanceof TypeError, String(error));
  }
  process.stdout.write(
    `${OUTCOME_PREFIX} ${JSON.stringify({
      mode,
      settled,
      setterCalls,
      nativeFailures,
      electron: process.versions.electron,
      node: process.versions.node,
      undici: process.versions.undici,
    })}\n`,
  );
} finally {
  prototype.setTypeOfService = nativeSetter;
  unused.destroy();
  await peer.terminate();
}

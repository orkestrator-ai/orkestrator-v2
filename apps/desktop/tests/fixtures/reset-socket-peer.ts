import { once } from "node:events";
import { Worker } from "node:worker_threads";

export const RESET_SOCKET_TIMEOUT_MS = 5_000;

// Keep the peer in another thread: the client must receive the kernel RST
// while its JS connect callback is still running, before Node closes its handle.
// This reproduces the undici race without fabricating a setter error or errno.
//
// The peer resets when the setter asks it to, or else as soon as request bytes
// arrive. undici calls the setter before it writes anything, so the fallback
// never pre-empts the race; it only stops the request hanging on a runtime
// whose undici no longer calls the setter for a default request (Electron
// 45.4.1's bundled undici 7.30.2 skips it when no type of service was asked for).
export function createResetSocketPeer() {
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

  const port = once(peer, "message").then(([port]) => Number(port));
  const waitForReset = () => Atomics.wait(reset, 0, 0, RESET_SOCKET_TIMEOUT_MS) !== "timed-out";

  return {
    port,
    waitForReset,
    resetBeforeSocketCallbackReturns() {
      peer.postMessage("reset");
      return waitForReset();
    },
    wasReset: () => Atomics.load(reset, 0) === 1,
    dispose: () => peer.terminate(),
  };
}

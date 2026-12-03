import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { Worker } from "node:worker_threads";
import { installSocketTypeOfServiceGuard } from "../../electron/socket-tos-guard";

// Runs inside Electron's own Node (ELECTRON_RUN_AS_NODE=1). Every mode ends by
// printing one `RESULT <json>` line and exiting 0, except an unguarded fetch
// whose setter error escapes: that one must crash this child with the real
// uncaught exception, exactly as it would crash the app's main process.
//
//   native     the real reset race on a plain socket, unguarded then guarded
//   unguarded  the same race under fetch, without the guard
//   guarded    the same race under fetch, with the guard installed

type TosSocket = net.Socket & { setTypeOfService(tos: number): net.Socket };
type Mode = "native" | "unguarded" | "guarded";

const mode = process.argv[2] as Mode;
assert.ok(["native", "unguarded", "guarded"].includes(mode), `unknown mode ${mode}`);

const prototype = net.Socket.prototype as TosSocket;
const nativeSetter = prototype.setTypeOfService;
assert.equal(typeof nativeSetter, "function", "Electron must expose the native TOS setter");
const unused = new net.Socket() as TosSocket;
assert.equal(nativeSetter.call(unused, 0), unused);
assert.throws(() => nativeSetter.call(unused, 999), { code: "ERR_OUT_OF_RANGE" });

// Keep the peer in another thread: the client must receive the kernel RST
// while its JS callback is still running, before Node closes its handle.
// This reproduces the race without fabricating a setter error or errno.
//
// The peer resets a connection when the client asks (from inside its
// callback), or as soon as the connection carries request bytes. The second
// trigger is what keeps a fetch from waiting forever for a response when the
// runtime's fetch never calls the setter: undici calls it before writing the
// request line, so bytes arriving unasked mean it was not called.
const reset = new Int32Array(new SharedArrayBuffer(4));
const peer = new Worker(
  `
    const { parentPort, workerData } = require("node:worker_threads");
    const net = require("node:net");
    let socket;
    let requested = false;
    function resetPeer(target) {
      if (!target || target.destroyed) return;
      target.resetAndDestroy();
      if (socket === target) socket = undefined;
      requested = false;
      Atomics.store(workerData, 0, 1);
      Atomics.notify(workerData, 0);
    }
    const server = net.createServer((accepted) => {
      socket = accepted;
      accepted.on("error", () => {});
      accepted.once("data", () => resetPeer(accepted));
      if (requested) resetPeer(accepted);
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
    parentPort.on("message", () => {
      requested = true;
      resetPeer(socket);
    });
  `,
  { eval: true, execArgv: [], workerData: reset },
);

function awaitPeerReset(): void {
  peer.postMessage("reset");
  assert.notEqual(Atomics.wait(reset, 0, 0, 5_000), "timed-out", "peer did not reset");
}

function report(result: Record<string, unknown>): void {
  process.stdout.write(
    `RESULT ${JSON.stringify({
      mode,
      electron: process.versions.electron,
      node: process.versions.node,
      undici: process.versions.undici,
      ...result,
    })}\n`,
  );
}

type NativeOutcome =
  | { outcome: "threw"; code?: string; syscall?: string }
  | { outcome: "returned"; returnedSocket: boolean };

/** Connects, lets the peer reset the connection, then calls the socket's setter. */
async function nativeRace(port: number): Promise<NativeOutcome> {
  Atomics.store(reset, 0, 0);
  const socket = new net.Socket() as TosSocket;
  socket.on("error", () => {});
  const closed = once(socket, "close");
  const outcome = await new Promise<NativeOutcome>((resolve) => {
    socket.connect(port, "127.0.0.1", () => {
      awaitPeerReset();
      try {
        resolve({ outcome: "returned", returnedSocket: socket.setTypeOfService(0) === socket });
      } catch (error) {
        const { code, syscall } = error as NodeJS.ErrnoException;
        resolve({ outcome: "threw", code, syscall });
      }
    });
  });
  socket.destroy();
  await closed;
  return outcome;
}

try {
  const [port] = (await once(peer, "message")) as [number];

  if (mode === "native") {
    const unguarded = await nativeRace(port);
    // Count native failures beneath the guard, so a guarded call that returns
    // the socket can be told apart from a race that did not happen this time.
    let guardedNativeFailures = 0;
    prototype.setTypeOfService = function (this: TosSocket, tos: number) {
      try {
        return nativeSetter.call(this, tos);
      } catch (error) {
        guardedNativeFailures++;
        throw error;
      }
    };
    const observedSetter = prototype.setTypeOfService;
    installSocketTypeOfServiceGuard();
    assert.notEqual(prototype.setTypeOfService, observedSetter);
    const guarded = await nativeRace(port);
    report({ unguarded, guarded, guardedNativeFailures });
  } else {
    let setterCalls = 0;
    let nativeFailures = 0;
    let nativeError: { code?: string; syscall?: string } | undefined;
    // Observe the real setter and synchronize the peer reset at undici's call.
    // The exception below is created by Electron's Node, including its syscall.
    prototype.setTypeOfService = function (this: TosSocket, tos: number) {
      setterCalls++;
      awaitPeerReset();
      try {
        return nativeSetter.call(this, tos);
      } catch (error) {
        nativeFailures++;
        const { code, syscall } = error as NodeJS.ErrnoException;
        nativeError = { code, syscall };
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
    // terminate this child, just as in the app. The timeout is only a backstop
    // so a change in the runtime surfaces as a reported outcome, never a hang.
    let fetchOutcome: string;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/reset`, {
        signal: AbortSignal.timeout(5_000),
      });
      fetchOutcome = `resolved ${response.status}`;
    } catch (error) {
      fetchOutcome = `rejected ${(error as Error).name}`;
    }
    report({ setterCalls, nativeFailures, nativeError, fetch: fetchOutcome });
  }
} finally {
  prototype.setTypeOfService = nativeSetter;
  unused.destroy();
  await peer.terminate();
}

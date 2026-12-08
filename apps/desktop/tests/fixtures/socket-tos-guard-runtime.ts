import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { inspect } from "node:util";
import { installSocketTypeOfServiceGuard } from "../../electron/socket-tos-guard";
import { createResetSocketPeer, RESET_SOCKET_TIMEOUT_MS } from "./reset-socket-peer";

// Run by socket-tos-guard.integration.test.ts under ELECTRON_RUN_AS_NODE; never
// import it, it runs on load. Whenever the run settles without an uncaught
// exception it prints one `socket-tos-guard-outcome <json>` line (the test
// parses that prefix). An unguarded runtime that still has the race instead
// dies on the uncaught `setTypeOfService` EINVAL (exit 1).
const OUTCOME_PREFIX = "socket-tos-guard-outcome";

export type Outcome = {
  mode: "guarded" | "unguarded" | "guarded-native";
  settled: "rejected" | "resolved" | "timed-out" | "returned";
  peerReset: boolean;
  fetchError?: string;
  setterCalls: number;
  nativeFailures: number;
  electron?: string;
  node?: string;
  undici?: string;
};

type TosSocket = net.Socket & { setTypeOfService(tos: number): net.Socket };
const prototype = net.Socket.prototype as TosSocket;
const nativeSetter = prototype.setTypeOfService;
assert.equal(typeof nativeSetter, "function", "Electron must expose the native TOS setter");
const unused = new net.Socket() as TosSocket;
assert.equal(nativeSetter.call(unused, 0), unused);
assert.throws(() => nativeSetter.call(unused, 999), { code: "ERR_OUT_OF_RANGE" });

const peer = createResetSocketPeer();

let setterCalls = 0;
let nativeFailures = 0;
const mode = process.argv[2];
try {
  assert.ok(
    mode === "guarded" || mode === "unguarded" || mode === "guarded-native",
    `unknown mode ${mode}`,
  );
  const port = await peer.port;
  // Observe the real setter and synchronize the peer reset at undici's call.
  // The exception below is created by Electron's Node, including its syscall.
  prototype.setTypeOfService = function (tos: number) {
    setterCalls++;
    assert.ok(peer.resetBeforeSocketCallbackReturns(), "peer did not reset");
    try {
      return nativeSetter.call(this, tos);
    } catch (error) {
      nativeFailures++;
      assert.equal((error as NodeJS.ErrnoException).code, "EINVAL");
      assert.equal((error as NodeJS.ErrnoException).syscall, "setTypeOfService");
      throw error;
    }
  };
  if (mode !== "unguarded") {
    const observedSetter = prototype.setTypeOfService;
    installSocketTypeOfServiceGuard();
    assert.notEqual(prototype.setTypeOfService, observedSetter);
    const guardedSetter = prototype.setTypeOfService;
    installSocketTypeOfServiceGuard();
    assert.equal(prototype.setTypeOfService, guardedSetter);
  }
  let settled: Outcome["settled"];
  let fetchError: string | undefined;
  if (mode === "guarded-native") {
    // Exercise the real macOS errno even when undici never calls the setter.
    const socket = net.createConnection({ host: "127.0.0.1", port }) as TosSocket;
    try {
      await once(socket, "connect", { signal: AbortSignal.timeout(RESET_SOCKET_TIMEOUT_MS) });
      assert.equal(socket.setTypeOfService(0), socket);
      settled = "returned";
    } finally {
      socket.destroy();
    }
  } else {
    // Let an escaped socket-event error terminate the child, as in the app.
    try {
      await fetch(`http://127.0.0.1:${port}/reset`, {
        signal: AbortSignal.timeout(RESET_SOCKET_TIMEOUT_MS),
      });
      settled = "resolved";
    } catch (error) {
      fetchError = inspect(error, { depth: 2 });
      if (error instanceof DOMException && error.name === "TimeoutError") {
        settled = "timed-out";
      } else {
        const code = error instanceof TypeError && (error.cause as NodeJS.ErrnoException)?.code;
        assert.ok(
          code === "ECONNRESET" || code === "EPIPE" || code === "UND_ERR_SOCKET",
          fetchError,
        );
        // The client can see the RST just before the worker publishes its acknowledgment.
        assert.ok(peer.waitForReset(), fetchError);
        settled = "rejected";
      }
    }
  }
  const outcome: Outcome = {
    mode,
    settled,
    peerReset: peer.wasReset(),
    fetchError,
    setterCalls,
    nativeFailures,
    electron: process.versions.electron,
    node: process.versions.node,
    undici: process.versions.undici,
  };
  process.stdout.write(`${OUTCOME_PREFIX} ${JSON.stringify(outcome)}\n`);
} finally {
  prototype.setTypeOfService = nativeSetter;
  unused.destroy();
  await peer.dispose();
}

import { expect, test } from "@playwright/test";
import net from "node:net";
import { installSocketTypeOfServiceGuard } from "../../apps/desktop/electron/socket-tos-guard";
import {
  createResetSocketPeer,
  RESET_SOCKET_TIMEOUT_MS,
} from "../../apps/desktop/tests/fixtures/reset-socket-peer";

type TosSocket = net.Socket & { setTypeOfService(tos: number): net.Socket };

test("the Electron Playwright worker survives a reset during undici's socket TOS call", async () => {
  test.skip(
    process.platform !== "darwin" || !["7.29.1", "7.30.1"].includes(process.versions.undici ?? ""),
    "Requires macOS and a bundled undici version known to set TOS on a default fetch",
  );
  const prototype = net.Socket.prototype as TosSocket;
  const configuredSetter = prototype.setTypeOfService;
  expect(typeof configuredSetter).toBe("function");
  // An already guarded setter is recognised on a copy. This assertion
  // detects a missing config install even if the native race does not fire.
  const isolatedPrototype: TosSocket = Object.create(prototype);
  installSocketTypeOfServiceGuard(isolatedPrototype);
  expect(isolatedPrototype.setTypeOfService).toBe(configuredSetter);

  const peer = createResetSocketPeer();
  let setterCalls = 0;
  try {
    const port = await peer.port;
    // The config has already run in this worker. Keep its setter and trigger
    // the peer reset before handing off to it, while Node still has the handle.
    prototype.setTypeOfService = function (tos) {
      setterCalls++;
      expect(peer.resetBeforeSocketCallbackReturns()).toBe(true);
      return configuredSetter.call(this, tos);
    };
    const error: Error = await fetch(`http://127.0.0.1:${port}/reset`, {
      signal: AbortSignal.timeout(RESET_SOCKET_TIMEOUT_MS),
    }).then(
      () => {
        throw new Error("fetch unexpectedly resolved after the peer reset");
      },
      (error: Error) => error,
    );
    expect(error).toBeInstanceOf(TypeError);
    expect(error.message).toBe("fetch failed");
    expect(error.cause).toHaveProperty(
      "code",
      expect.stringMatching(/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/),
    );
    expect(setterCalls).toBeGreaterThan(0);
  } finally {
    prototype.setTypeOfService = configuredSetter;
    await peer.dispose();
  }
});

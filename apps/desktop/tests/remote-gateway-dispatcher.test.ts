import { afterEach, describe, expect, test } from "bun:test";

import {
  closeRemoteGatewayDispatcher,
  REMOTE_GATEWAY_KEEP_ALIVE_MS,
  remoteGatewayDispatcher,
} from "../electron/remote-gateway-dispatcher";

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");
const GLOBAL_DISPATCHER_V2 = Symbol.for("undici.globalDispatcher.2");

afterEach(() => closeRemoteGatewayDispatcher());

/** Stands in for Node's built-in undici `Agent`. */
function agentClass() {
  const created: unknown[] = [];
  let closed = 0;
  class Agent {
    constructor(readonly options?: unknown) {
      created.push(options);
    }
    dispatch() {
      return true;
    }
    async close() {
      closed += 1;
    }
  }
  return { Agent, created, closed: () => closed };
}

describe("remoteGatewayDispatcher", () => {
  test("makes one keep-alive pool from the undici Node's fetch runs on", async () => {
    const { Agent, created, closed } = agentClass();
    const environment = {
      global: { [GLOBAL_DISPATCHER]: new Agent() } as Record<symbol, unknown>,
      loadFetch: () => {
        throw new Error("already loaded");
      },
      nodeFetch: true,
    };
    const pool = remoteGatewayDispatcher(environment);
    expect(pool).toBeInstanceOf(Agent);
    expect(remoteGatewayDispatcher(environment)).toBe(pool!);
    expect(created.at(-1)).toEqual({
      keepAliveTimeout: REMOTE_GATEWAY_KEEP_ALIVE_MS,
      keepAliveMaxTimeout: REMOTE_GATEWAY_KEEP_ALIVE_MS,
    });
    // Below the gateway's 120 s, so the client closes an idle connection first.
    expect(REMOTE_GATEWAY_KEEP_ALIVE_MS).toBeLessThan(120_000);
    await closeRemoteGatewayDispatcher();
    expect(closed()).toBe(1);
  });

  test("loads Node's undici when nothing has called fetch yet", () => {
    const { Agent } = agentClass();
    const global: Record<symbol, unknown> = {};
    let loads = 0;
    const pool = remoteGatewayDispatcher({
      global,
      loadFetch: () => {
        loads += 1;
        global[GLOBAL_DISPATCHER] = new Agent();
      },
      nodeFetch: true,
    });
    expect(loads).toBe(1);
    expect(pool).toBeInstanceOf(Agent);
  });

  test("reads undici's version 2 key before the compatibility wrapper under version 1", () => {
    const { Agent } = agentClass();
    // undici 8 (Node 26) stores a wrapper that is not an Agent under the version 1 key.
    class Dispatcher1Wrapper {
      dispatch() {
        return true;
      }
    }
    const pool = remoteGatewayDispatcher({
      global: {
        [GLOBAL_DISPATCHER_V2]: new Agent(),
        [GLOBAL_DISPATCHER]: new Dispatcher1Wrapper(),
      },
      loadFetch: () => undefined,
      nodeFetch: true,
    });
    expect(pool).toBeInstanceOf(Agent);
  });

  test("a replaced version 2 dispatcher is not bypassed through the version 1 key", () => {
    const { Agent } = agentClass();
    class ProxyAgent {
      dispatch() {
        return true;
      }
    }
    expect(
      remoteGatewayDispatcher({
        global: { [GLOBAL_DISPATCHER_V2]: new ProxyAgent(), [GLOBAL_DISPATCHER]: new Agent() },
        loadFetch: () => undefined,
        nodeFetch: true,
      }),
    ).toBeUndefined();
  });

  test("leaves the default dispatcher under Bun or a replaced global dispatcher", () => {
    const { Agent } = agentClass();
    expect(
      remoteGatewayDispatcher({
        global: { [GLOBAL_DISPATCHER]: new Agent() },
        loadFetch: () => undefined,
        nodeFetch: false,
      }),
    ).toBeUndefined();
    class ProxyAgent {
      dispatch() {
        return true;
      }
    }
    expect(
      remoteGatewayDispatcher({
        global: { [GLOBAL_DISPATCHER]: new ProxyAgent() },
        loadFetch: () => undefined,
        nodeFetch: true,
      }),
    ).toBeUndefined();
  });

  test("Node fetch accepts the pool created from its built-in Agent", async () => {
    const built = await Bun.build({
      entrypoints: [new URL("../electron/remote-gateway-dispatcher.ts", import.meta.url).pathname],
      target: "node",
    });
    expect(built.success).toBe(true);
    const dispatcherModule = `data:text/javascript;base64,${Buffer.from(await built.outputs[0]!.text()).toString("base64")}`;
    const child = Bun.spawn(
      [
        "node",
        "--input-type=module",
        "--eval",
        `
          import assert from "node:assert/strict";
          import { createServer } from "node:http";
          import { once } from "node:events";
          import {
            closeRemoteGatewayDispatcher, remoteGatewayDispatcher
          } from ${JSON.stringify(dispatcherModule)};
          const server = createServer((_request, response) => response.end("ok"));
          server.listen(0, "127.0.0.1");
          await once(server, "listening");
          try {
            const pool = remoteGatewayDispatcher();
            const builtin =
              globalThis[Symbol.for("undici.globalDispatcher.2")] ??
              globalThis[Symbol.for("undici.globalDispatcher.1")];
            assert.ok(builtin);
            assert.ok(pool instanceof builtin.constructor);
            assert.notEqual(pool, builtin);
            const response = await fetch("http://127.0.0.1:" + server.address().port, { dispatcher: pool });
            assert.equal(await response.text(), "ok");
          } finally {
            await closeRemoteGatewayDispatcher();
            server.close();
          }
        `,
      ],
      { stderr: "pipe", stdout: "ignore", signal: AbortSignal.timeout(5_000) },
    );
    const [exit, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
    expect(exit, stderr).toBe(0);
  });
});

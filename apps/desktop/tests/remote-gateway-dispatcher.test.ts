import { afterEach, describe, expect, test } from "bun:test";

import {
  closeRemoteGatewayDispatcher,
  REMOTE_GATEWAY_KEEP_ALIVE_MS,
  remoteGatewayDispatcher,
} from "../electron/remote-gateway-dispatcher";

const GLOBAL_DISPATCHER = Symbol.for("undici.globalDispatcher.1");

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
});

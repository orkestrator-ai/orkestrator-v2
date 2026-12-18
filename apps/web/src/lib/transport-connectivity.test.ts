import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { LOCAL_CONNECTION_ID, type ConnectionList } from "@orkestrator/protocol/connections";
import { getWindowScope, resetWindowScopeForTests } from "@/lib/node-scope/app-window-scope";
import { readCoordinatorFor, resetReadCoordinatorForTests } from "@/lib/read-coordinator";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  installFakeReadCoordinator,
  type FakeReadEnvironment,
} from "@/lib/testing/read-coordinator";
import type { GatewayEventStreamConnectionState } from "@/lib/native/web-gateway";
import type { NodeTransport, NodeTransportOptions } from "@/lib/native/node-transport";
import { createBrowserNodeClient } from "@/lib/node-scope/browser-node-client";
import {
  connectionListDisconnected,
  getNodeConnectivity,
  getTransportConnectivity,
  onNodeReconnected,
  resetTransportConnectivityForTests,
  setTransportDisconnected,
  startTransportConnectivity,
  subscribeTransportConnectivity,
} from "./transport-connectivity";

let reads: FakeReadEnvironment;
let clock = 1_000;

beforeEach(() => {
  reads = installFakeReadCoordinator();
  clock = 1_000;
  resetTransportConnectivityForTests(() => clock);
});

afterEach(() => {
  resetTransportConnectivityForTests();
  resetReadCoordinatorForTests();
});

function fakeStream(initial: GatewayEventStreamConnectionState) {
  let state = initial;
  const listeners = new Set<(state: GatewayEventStreamConnectionState) => void>();
  return {
    eventStreamConnection: {
      state: () => state,
      subscribe(listener: (state: GatewayEventStreamConnectionState) => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    set(next: GatewayEventStreamConnectionState) {
      state = next;
      for (const listener of listeners) listener(next);
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

describe("transport connectivity", () => {
  test("pauses the read coordinator while any owner reports an outage", () => {
    setTransportDisconnected("gateway-event-stream", true);
    expect(reads.coordinator.getDiagnostics().disconnected).toBe(true);
    expect(getTransportConnectivity()).toEqual({ disconnected: true, since: 1_000 });

    clock = 2_000;
    setTransportDisconnected("desktop-connection", true);
    // The outage began with the first owner.
    expect(getTransportConnectivity()).toEqual({ disconnected: true, since: 1_000 });

    setTransportDisconnected("gateway-event-stream", false);
    expect(reads.coordinator.getDiagnostics().disconnected).toBe(true);
    expect(getTransportConnectivity()).toEqual({ disconnected: true, since: 2_000 });

    setTransportDisconnected("desktop-connection", false);
    expect(reads.coordinator.getDiagnostics().disconnected).toBe(false);
    expect(getTransportConnectivity()).toEqual({ disconnected: false, since: null });
  });

  test("a repeated report neither restarts the outage nor notifies", () => {
    let notifications = 0;
    const unsubscribe = subscribeTransportConnectivity(() => {
      notifications += 1;
    });
    setTransportDisconnected("gateway-event-stream", true);
    clock = 5_000;
    setTransportDisconnected("gateway-event-stream", true);
    setTransportDisconnected("desktop-connection", false);
    expect(notifications).toBe(1);
    expect(getTransportConnectivity().since).toBe(1_000);
    unsubscribe();
  });

  test("follows the gateway main stream and forgets it when stopped", () => {
    const stream = fakeStream("connecting");
    const stop = startTransportConnectivity(stream);
    expect(getTransportConnectivity().disconnected).toBe(false);

    stream.set("connected");
    stream.set("disconnected");
    expect(getTransportConnectivity().disconnected).toBe(true);
    expect(reads.coordinator.getDiagnostics().disconnected).toBe(true);

    stream.set("connected");
    expect(getTransportConnectivity().disconnected).toBe(false);

    stream.set("disconnected");
    stop();
    expect(stream.listenerCount).toBe(0);
    expect(getTransportConnectivity().disconnected).toBe(false);
  });

  test("adopts a stream that is already down when it starts", () => {
    const stop = startTransportConnectivity(fakeStream("disconnected"));
    expect(getTransportConnectivity().disconnected).toBe(true);
    stop();
  });

  test("a transport without a connection signal reports nothing", () => {
    const stop = startTransportConnectivity({});
    expect(getTransportConnectivity().disconnected).toBe(false);
    stop();
  });
});

describe("per node and the window aggregate", () => {
  afterEach(() => resetWindowScopeForTests());

  test("reconnect listeners follow only their node's final owner, even while the window stays offline", () => {
    const leaf = getWindowScope().open({
      role: "leaf",
      client: new FakeNodeClient({ nodeId: "bk_reconnect-leaf" as BackendId }),
    });
    const command = getWindowScope().commandScope();
    let leafCalls = 0;
    let commandCalls = 0;
    const stopLeaf = onNodeReconnected(leaf, () => {
      leafCalls += 1;
    });
    const stopCommand = onNodeReconnected(command, () => {
      commandCalls += 1;
    });
    expect(leafCalls).toBe(0);
    setTransportDisconnected("desktop-connection", true, command);
    setTransportDisconnected("gateway-event-stream", true, leaf);
    setTransportDisconnected("desktop-connection", true, leaf);
    setTransportDisconnected("gateway-event-stream", false, leaf);
    expect(leafCalls).toBe(0);
    expect(commandCalls).toBe(0);
    setTransportDisconnected("desktop-connection", false, leaf);
    expect(leafCalls).toBe(1);
    expect(commandCalls).toBe(0);
    expect(getTransportConnectivity().disconnected).toBe(true);
    setTransportDisconnected("desktop-connection", false, leaf);
    expect(leafCalls).toBe(1);
    setTransportDisconnected("desktop-connection", false, command);
    expect(commandCalls).toBe(1);
    expect(leafCalls).toBe(1);
    stopLeaf();
    stopCommand();
  });

  test("unsubscribe and scope disposal remove reconnect listeners without announcing a reconnect", () => {
    const leaf = getWindowScope().open({ role: "leaf", client: new FakeNodeClient() });
    let calls = 0;
    const stop = onNodeReconnected(leaf, () => {
      calls += 1;
    });
    stop();
    stop();
    setTransportDisconnected("gateway-event-stream", true, leaf);
    setTransportDisconnected("gateway-event-stream", false, leaf);
    expect(calls).toBe(0);
    onNodeReconnected(leaf, () => {
      calls += 1;
    });
    setTransportDisconnected("gateway-event-stream", true, leaf);
    leaf.dispose();
    expect(calls).toBe(0);
    // Registration and reports after disposal must be harmless no-ops.
    const stopDisposed = onNodeReconnected(leaf, () => {
      calls += 1;
    });
    setTransportDisconnected("gateway-event-stream", true, leaf);
    setTransportDisconnected("gateway-event-stream", false, leaf);
    stopDisposed();
    expect(calls).toBe(0);
    expect(getNodeConnectivity(leaf).disconnected).toBe(false);
  });

  test("a throwing reconnect listener does not suppress later listeners", () => {
    const scope = getWindowScope().commandScope();
    let calls = 0;
    const stopFirst = onNodeReconnected(scope, () => {
      throw new Error("listener failed");
    });
    const stopSecond = onNodeReconnected(scope, () => {
      calls += 1;
    });
    setTransportDisconnected("gateway-event-stream", true, scope);
    setTransportDisconnected("gateway-event-stream", false, scope);
    expect(calls).toBe(1);
    stopFirst();
    stopSecond();
  });

  test("a leaf's outage is its own, and the window aggregate shows it", () => {
    const client = new FakeNodeClient({ nodeId: "bk_leaf" as BackendId });
    const leaf = getWindowScope().open({ role: "leaf", client });
    const command = getWindowScope().commandScope();
    let notifications = 0;
    const unsubscribe = subscribeTransportConnectivity(() => {
      notifications += 1;
    });

    const stop = startTransportConnectivity(undefined, leaf);
    client.connection.set("connecting");
    expect(getNodeConnectivity(leaf).disconnected).toBe(false);
    client.connection.set("lapsed");
    expect(getNodeConnectivity(leaf)).toEqual({ disconnected: true, since: 1_000 });
    expect(getNodeConnectivity(command).disconnected).toBe(false);
    expect(readCoordinatorFor(leaf).getDiagnostics().disconnected).toBe(true);
    // The command scope's (fake) coordinator keeps reading.
    expect(reads.coordinator.getDiagnostics().disconnected).toBe(false);
    expect(getTransportConnectivity()).toEqual({ disconnected: true, since: 1_000 });

    clock = 3_000;
    setTransportDisconnected("desktop-connection", true);
    // The aggregate's outage began with the earliest node's.
    expect(getTransportConnectivity()).toEqual({ disconnected: true, since: 1_000 });
    expect(notifications).toBe(1);

    // A closing node no longer counts.
    leaf.dispose();
    expect(getTransportConnectivity()).toEqual({ disconnected: true, since: 3_000 });
    setTransportDisconnected("desktop-connection", false);
    expect(getTransportConnectivity()).toEqual({ disconnected: false, since: null });
    expect(notifications).toBe(3);
    stop();
    unsubscribe();
  });
});

/**
 * The parts of a leaf transport `createBrowserNodeClient` touches while
 * connecting: its main stream and the hello it reads on open.
 */
function fakeLeafTransport(options: NodeTransportOptions) {
  const stream = fakeStream("idle");
  const transport = {
    invoke: async () => undefined,
    listen: () => () => {},
    eventStreamReady: async () => {},
    eventStreamConnection: stream.eventStreamConnection,
    baseUrl: options.baseUrl,
    url: (pathname: string) => `${options.baseUrl}${pathname}`,
    setCredential: () => {},
    dispose: () => {},
  };
  return { transport: transport as unknown as NodeTransport, stream };
}

describe("a browser leaf's main stream", () => {
  test("a dropped stream is an outage until it reopens; a first connect is not", () => {
    let fake!: ReturnType<typeof fakeLeafTransport>;
    const client = createBrowserNodeClient({
      nodeId: "bk_leaf" as BackendId,
      transport: { baseUrl: "https://leaf.example", credential: "grant" } as NodeTransportOptions,
      createTransport: (options) => {
        fake = fakeLeafTransport(options);
        return fake.transport;
      },
    });
    const leaf = getWindowScope().open({ role: "leaf", client });
    let reconnects = 0;
    const stopListening = onNodeReconnected(leaf, () => {
      reconnects += 1;
    });
    const stop = startTransportConnectivity(undefined, leaf);
    try {
      // A first connect stays silent, as `connecting` folds it with a drop.
      fake.stream.set("connecting");
      expect(client.connection.get()).toBe("connecting");
      expect(getNodeConnectivity(leaf).disconnected).toBe(false);
      fake.stream.set("connected");
      expect(getNodeConnectivity(leaf).disconnected).toBe(false);

      // The drop: the client says `connecting` again, the raw stream does not.
      clock = 2_000;
      fake.stream.set("disconnected");
      expect(client.connection.get()).toBe("connecting");
      expect(getNodeConnectivity(leaf)).toEqual({ disconnected: true, since: 2_000 });
      expect(readCoordinatorFor(leaf).getDiagnostics().disconnected).toBe(true);
      // The command scope's reads carry on.
      expect(reads.coordinator.getDiagnostics().disconnected).toBe(false);

      // Reopened: one recovery, and reads resume.
      fake.stream.set("connected");
      expect(getNodeConnectivity(leaf).disconnected).toBe(false);
      expect(readCoordinatorFor(leaf).getDiagnostics().disconnected).toBe(false);
      expect(reconnects).toBe(1);
    } finally {
      stop();
      stopListening();
      leaf.dispose();
    }
  });
});

describe("connectionListDisconnected", () => {
  const list = (overrides: Partial<ConnectionList>): ConnectionList => ({
    activeConnectionId: LOCAL_CONNECTION_ID,
    connections: [],
    ...overrides,
  });

  test("Local is down only once the desktop reports it unavailable", () => {
    expect(connectionListDisconnected(list({}))).toBe(false);
    expect(connectionListDisconnected(list({ localAvailable: true }))).toBe(false);
    expect(connectionListDisconnected(list({ localAvailable: false }))).toBe(true);
  });

  test("a remote is down while reconnecting or unreachable, not while connecting", () => {
    const remote = (transport: NonNullable<ConnectionList["connections"][number]["transport"]>) =>
      list({
        activeConnectionId: "remote-1",
        // A stopped Local does not make the active remote unreachable.
        localAvailable: false,
        connections: [
          {
            id: "remote-1",
            name: "studio",
            address: "studio.tailnet.ts.net",
            kind: "remote",
            active: true,
            requiresToken: true,
            transport,
          } as ConnectionList["connections"][number],
        ],
      });
    expect(connectionListDisconnected(remote("connected"))).toBe(false);
    expect(connectionListDisconnected(remote("connecting"))).toBe(false);
    expect(connectionListDisconnected(remote("authentication-required"))).toBe(false);
    expect(connectionListDisconnected(remote("reconnecting"))).toBe(true);
    expect(connectionListDisconnected(remote("unreachable"))).toBe(true);
  });
});

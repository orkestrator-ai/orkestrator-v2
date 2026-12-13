/**
 * Plan item 3010: a terminal belongs to the node whose scope renders it. Its
 * commands, its output and its reconnect re-read all go to that node's client,
 * so input is ordered by that node's transport and never by another's.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { BackendId } from "@orkestrator/protocol/federation";
import type { ReactNode } from "react";
import { NodeScopeProvider, WindowScopeProvider } from "@/lib/node-scope/providers";
import type { NodeScope } from "@/lib/node-scope/node-scope";
import { WindowScope } from "@/lib/node-scope/window-scope";
import { createBrowserNodeClient } from "@/lib/node-scope/browser-node-client";
import { createNodeTransport } from "@/lib/native/node-transport";
import { FakeNodeClient } from "@/test/render-in-node-scope";
import { installControlledTimeout } from "../../../../tests/helpers/controlled-timeout";
import { TERMINAL_INPUT_SILENCE_MS, useTerminal } from "./useTerminal";

const NODE_A = "bk_terminal-a" as BackendId;
const NODE_B = "bk_terminal-b" as BackendId;

let windowScope: WindowScope | null = null;

afterEach(() => {
  windowScope?.dispose();
  windowScope = null;
});

/** A node with one local PTY, `pty-1`: session ids are node-local, so both nodes use it. */
function nodeClient(nodeId: BackendId): FakeNodeClient {
  return new FakeNodeClient({
    nodeId,
    invoke: {
      create_local_terminal_session: { sessionId: "pty-1", created: true, bootstrapped: false },
      start_local_terminal_session: null,
      local_terminal_write: null,
      local_terminal_resize: null,
      close_local_terminal_session: null,
      get_terminal_session: null,
      get_terminal_state_snapshot: null,
      get_terminal_output_snapshot: { output: "", revision: 0, generation: 1, truncated: false },
      acknowledge_terminal_snapshot: null,
    },
  });
}

function twoNodes() {
  windowScope = new WindowScope();
  const clientA = nodeClient(NODE_A);
  const clientB = nodeClient(NODE_B);
  const a = windowScope.open({ role: "command", client: clientA });
  const b = windowScope.open({ role: "leaf", client: clientB });
  return { a, b, clientA, clientB };
}

function inScope(scope: NodeScope) {
  return ({ children }: { children: ReactNode }) => (
    <WindowScopeProvider windowScope={windowScope!}>
      <NodeScopeProvider scope={scope}>{children}</NodeScopeProvider>
    </WindowScopeProvider>
  );
}

function renderTerminal(scope: NodeScope, received: string[], replayOutputBuffer = false) {
  const decoder = new TextDecoder();
  return renderHook(
    () =>
      useTerminal({
        containerId: null,
        environmentId: "env-1",
        isLocal: true,
        terminalKey: "env-1:default",
        replayOutputBuffer,
        onData: (data) => {
          received.push(decoder.decode(data));
        },
      }),
    { wrapper: inScope(scope) },
  );
}

test("a terminal on node B uses B's commands and B's terminal transport", async () => {
  const { b, clientA, clientB } = twoNodes();
  const received: string[] = [];
  const { result, unmount } = renderTerminal(b, received);

  await act(() => result.current.connect());
  await waitFor(() => expect(result.current.isConnected).toBe(true));

  expect(clientB.calls("create_local_terminal_session")).toHaveLength(1);
  expect(clientB.calls("start_local_terminal_session")).toHaveLength(1);
  expect(clientB.listenerCount("terminal-output-pty-1")).toBe(1);
  expect(clientA.invocations).toEqual([]);
  expect(clientA.listenerCount()).toBe(0);

  act(() => clientB.emitTerminalOutput("pty-1", { text: "from B", revision: 1, generation: 1 }));
  await waitFor(() => expect(received).toEqual(["from B"]));

  // Node A's identical session id is a different PTY: its output never arrives here.
  act(() => clientA.emitTerminalOutput("pty-1", { text: "from A", revision: 2, generation: 1 }));
  expect(received).toEqual(["from B"]);

  await act(() => result.current.write("ls\r"));
  expect(clientB.calls("local_terminal_write").map((call) => call.args)).toEqual([
    { sessionId: "pty-1", data: "ls\r" },
  ]);
  expect(clientA.calls("local_terminal_write")).toEqual([]);

  unmount();
  expect(clientB.listenerCount("terminal-output-pty-1")).toBe(0);
});

test("terminal input is ordered per node", async () => {
  const { a, b, clientA, clientB } = twoNodes();
  const onA = renderTerminal(a, []);
  const onB = renderTerminal(b, []);
  await act(() => onA.result.current.connect());
  await act(() => onB.result.current.connect());
  await waitFor(() => expect(onA.result.current.isConnected).toBe(true));
  await waitFor(() => expect(onB.result.current.isConnected).toBe(true));

  await act(async () => {
    await onA.result.current.write("a1");
    await onB.result.current.write("b1");
    await onA.result.current.write("a2");
    await onB.result.current.write("b2");
  });

  const writes = (client: FakeNodeClient) =>
    client.calls("local_terminal_write").map((call) => call.args.data);
  expect(writes(clientA)).toEqual(["a1", "a2"]);
  expect(writes(clientB)).toEqual(["b1", "b2"]);
  onA.unmount();
  onB.unmount();
});

test("a replaying terminal on node B re-reads when B's connection comes back", async () => {
  const { b, clientB } = twoNodes();
  const { result, unmount } = renderTerminal(b, [], true);
  await act(() => result.current.connect());
  await waitFor(() => expect(result.current.isConnected).toBe(true));
  const reads = () => clientB.calls("get_terminal_state_snapshot").length;
  const before = reads();

  act(() => clientB.connection.set("connecting"));
  act(() => clientB.connection.set("live"));

  await waitFor(() => expect(reads()).toBeGreaterThan(before));
  unmount();
});

test("adding a terminal through the browser stream keeps the existing snapshot acknowledged", async () => {
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  const encoder = new TextEncoder();
  const filters: string[][] = [];
  let terminalStreamCount = 0;
  globalThis.EventSource = undefined as unknown as typeof EventSource;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/hello")) return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/events")) {
      const events = url.searchParams.get("includeEvents");
      return new Response(
        new ReadableStream({
          start(controller) {
            if (!events) return;
            terminalStreamCount += 1;
            controller.enqueue(
              encoder.encode(
                'data: {"event":"gateway.terminal-stream","payload":{"streamId":"shared"}}\n\n',
              ),
            );
          },
        }),
      );
    }
    if (!url.pathname.endsWith("/invoke")) throw new Error(`Unexpected request ${url.pathname}`);
    const call = JSON.parse(String(init?.body)) as {
      command: string;
      args: Record<string, unknown>;
    };
    switch (call.command) {
      case "get_terminal_session":
        return Response.json({ result: { id: call.args.sessionId, running: true } });
      case "get_terminal_output_snapshot":
        return Response.json({
          result: { output: "screen", revision: 1, generation: 1, truncated: false },
        });
      case "set_terminal_stream_events":
        filters.push(call.args.events as string[]);
        return Response.json({ result: { status: "applied" } });
      default:
        return Response.json({ result: null });
    }
  }) as typeof fetch;
  windowScope = new WindowScope();
  const options = { baseUrl: "https://terminal.example", credential: "test-token" };
  const transport = createNodeTransport(options);
  // The browser transport consumes snapshot acknowledgements locally for SSE.
  const invoke = spyOn(transport, "invoke");
  const client = createBrowserNodeClient({
    nodeId: NODE_B,
    transport: options,
    createTransport: () => transport,
  });
  const scope = windowScope.open({ role: "leaf", client });
  const mount = (existingSessionId: string) =>
    renderHook(
      () =>
        useTerminal({
          containerId: null,
          environmentId: "env-1",
          isLocal: true,
          existingSessionId,
          attachExistingOnly: true,
          persistSession: true,
          replayOutputBuffer: true,
        }),
      { wrapper: inScope(scope) },
    );
  const snapshots = (sessionId: string) =>
    invoke.mock.calls
      .filter(
        ([command, args]) =>
          args?.sessionId === sessionId &&
          [
            "get_terminal_state_snapshot",
            "get_terminal_output_snapshot",
            "terminal_snapshot_applied",
          ].includes(command),
      )
      .map(([command]) => command);
  const expected = [
    "get_terminal_state_snapshot",
    "get_terminal_output_snapshot",
    "terminal_snapshot_applied",
  ];
  const a = mount("pty-a");
  const b = mount("pty-b");
  try {
    await act(() => a.result.current.connect());
    expect(a.result.current.isConnected).toBe(true);
    expect(snapshots("pty-a")).toEqual(expected);
    await act(() => b.result.current.connect());
    expect(b.result.current.isConnected).toBe(true);
    expect(snapshots("pty-b")).toEqual(expected);
    expect(snapshots("pty-a")).toEqual(expected);
    expect(filters).toEqual([["terminal-output-pty-a", "terminal-output-pty-b"]]);
    expect(terminalStreamCount).toBe(1);
  } finally {
    b.unmount();
    a.unmount();
    windowScope.dispose();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
  }
});

test("a silent shared browser stream is replaced for every terminal on it after a proven miss", async () => {
  // Two terminals share one filtered stream that stops delivering while its
  // commands still succeed. Removing and re-adding one terminal's listener
  // would only change the filter in place, keeping both on the dead stream.
  const originalFetch = globalThis.fetch;
  const originalEventSource = globalThis.EventSource;
  const encoder = new TextEncoder();
  const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
  const send = (stream: number, event: string, payload: unknown) =>
    streams[stream]!.enqueue(encoder.encode(`data: ${JSON.stringify({ event, payload })}\n\n`));
  let backendRevision = 1;
  globalThis.EventSource = undefined as unknown as typeof EventSource;
  globalThis.fetch = (async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/hello")) return new Response(null, { status: 404 });
    if (url.pathname.endsWith("/events")) {
      const events = url.searchParams.get("includeEvents");
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            if (!events) return;
            streams.push(controller);
            send(streams.length - 1, "gateway.terminal-stream", {
              streamId: `shared-${streams.length}`,
            });
          },
        }),
      );
    }
    if (!url.pathname.endsWith("/invoke")) throw new Error(`Unexpected request ${url.pathname}`);
    const call = JSON.parse(String(init?.body)) as {
      command: string;
      args: Record<string, unknown>;
    };
    switch (call.command) {
      case "get_terminal_session":
        return Response.json({ result: { id: call.args.sessionId, running: true } });
      case "get_terminal_output_snapshot": {
        const since = call.args.sinceRevision as number | undefined;
        if (since === undefined) {
          return Response.json({
            result: { output: "screen", revision: 1, generation: 1, truncated: false },
          });
        }
        const missed = call.args.sessionId === "pty-a" && since < backendRevision ? "missed" : "";
        return Response.json({
          result: { mode: "delta", output: missed, revision: backendRevision, generation: 1 },
        });
      }
      case "set_terminal_stream_events":
        return Response.json({ result: { status: "applied" } });
      default:
        return Response.json({ result: null });
    }
  }) as typeof fetch;
  windowScope = new WindowScope();
  const options = { baseUrl: "https://terminal.example", credential: "test-token" };
  const transport = createNodeTransport(options);
  const client = createBrowserNodeClient({
    nodeId: NODE_B,
    transport: options,
    createTransport: () => transport,
  });
  const scope = windowScope.open({ role: "leaf", client });
  const received = { a: [] as string[], b: [] as string[] };
  const decoder = new TextDecoder();
  const mount = (existingSessionId: "pty-a" | "pty-b") =>
    renderHook(
      () =>
        useTerminal({
          containerId: null,
          environmentId: "env-1",
          isLocal: true,
          existingSessionId,
          attachExistingOnly: true,
          persistSession: true,
          replayOutputBuffer: true,
          onReplay: (data) =>
            void received[existingSessionId.slice(4) as "a" | "b"].push(decoder.decode(data)),
          onData: (data) => {
            received[existingSessionId.slice(4) as "a" | "b"].push(decoder.decode(data));
          },
        }),
      { wrapper: inScope(scope) },
    );
  const a = mount("pty-a");
  const b = mount("pty-b");
  const clock = installControlledTimeout(TERMINAL_INPUT_SILENCE_MS);
  try {
    await act(() => a.result.current.connect());
    await act(() => b.result.current.connect());
    expect(streams).toHaveLength(1);

    // The shell answered, but the stream delivered nothing.
    backendRevision = 2;
    await act(() => a.result.current.write("ls\r"));
    expect(clock.advance()).toBe(1);
    await waitFor(() => expect(received.a).toContain("missed"));
    await waitFor(() => expect(streams).toHaveLength(2));

    // Output nobody typed for arrives live on the fresh stream, for both.
    await act(async () => {
      send(1, "terminal-output-pty-a", { text: "later", revision: 3, generation: 1 });
      send(1, "terminal-output-pty-b", { text: "other", revision: 3, generation: 1 });
    });
    await waitFor(() => expect(received.a.at(-1)).toBe("later"));
    await waitFor(() => expect(received.b.at(-1)).toBe("other"));
    expect(a.result.current.isConnected).toBe(true);
    expect(b.result.current.isConnected).toBe(true);
  } finally {
    clock.restore();
    b.unmount();
    a.unmount();
    windowScope.dispose();
    globalThis.fetch = originalFetch;
    globalThis.EventSource = originalEventSource;
  }
});

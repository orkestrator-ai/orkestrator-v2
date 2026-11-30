/**
 * Leaf terminal input on the desktop path: Electron main's `BackendHttpClient`
 * typing into a leaf workspace's terminal, before and after it moved to the
 * terminal WebSocket (the browser equivalent is
 * `terminal-input-results-probe.ts`; results are in
 * docs/architecture/remote-gateway.md):
 *
 *   mise exec -- bun apps/backend/scripts/terminal-input-desktop-probe.ts \
 *     [--latency-ms 40] [--out result.json]
 *
 * Starts, in this process, the same leaf gateway (a fake terminal backend
 * that echoes every write), command node relay and delaying proxy as the
 * browser probe, on ephemeral 127.0.0.1 ports with random tokens that are
 * never printed. For each route (`direct`, `relay`, `latency`) it types with
 * two clients: `http`, main's client as it was (every write a POST that waits
 * for the previous one), and `websocket`, the workspace client now (writes on
 * the terminal socket without waiting for results, HTTP until the channel is
 * ready). Keys go one at a time, as main receives them over IPC: 52 keys
 * 25 ms apart, then 316 with no delay.
 *
 * Per run: HTTP write requests and socket frames, result frames, per-key
 * latency (issue to result: median, p95, max), the time from the first key to
 * the last result, and whether the leaf received every key once, in order.
 * Never content. Exits 1 when a run lost, duplicated or reordered input.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";

import { configureLogger } from "@orkestrator/protocol/logger";
import { parseBackendId } from "@orkestrator/protocol/federation";

import { BackendHttpClient } from "../../desktop/electron/backend-process.js";
import { ClientGrantService } from "../src/core/nodes/client-grants.js";
import {
  BURST_KEYS,
  keysFor,
  LEAF_NODE,
  percentile,
  round,
  SESSION,
  startCommand,
  startLatencyProxy,
  startLeaf,
  TYPED_KEYS,
  TYPING_DELAY_MS,
} from "./terminal-input-results-probe.js";

type Route = "direct" | "relay" | "latency";
type Transport = "http" | "websocket";

export type DesktopPhase = {
  keys: number;
  httpWriteRequests: number;
  socketFrames: number;
  resultFrames: number;
  failed: number;
  medianMs: number;
  p95Ms: number;
  maxMs: number;
  /** First key issued to last result received. */
  totalMs: number;
};

export type DesktopRun = {
  route: Route;
  transport: Transport;
  typing: DesktopPhase;
  noDelay: DesktopPhase;
  /** The leaf received every key once, in order. */
  writesIntact: boolean;
};

/** Counts POSTs that carry terminal input; reads no content beyond the command name. */
function countTerminalWrites() {
  const original = globalThis.fetch;
  let writes = 0;
  globalThis.fetch = Object.assign(
    (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      if (typeof init?.body === "string" && init.body.startsWith('{"command":"terminal_write"')) {
        writes += 1;
      }
      return original(input, init);
    },
    { preconnect: original.preconnect },
  ) as typeof fetch;
  return {
    count: () => writes,
    restore: () => {
      globalThis.fetch = original;
    },
  };
}

async function waitUntil(predicate: () => boolean, message: string, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function typePhase(
  client: BackendHttpClient,
  text: string,
  delayMs: number,
  httpWrites: () => number,
): Promise<DesktopPhase> {
  const before = client.terminalSocketStats();
  const httpBefore = httpWrites();
  const latencies: number[] = [];
  let failed = 0;
  const started = performance.now();
  const results: Promise<void>[] = [];
  for (const key of text) {
    const issued = performance.now();
    results.push(
      client.invoke("terminal_write", { sessionId: SESSION, data: key }).then(
        () => {
          latencies.push(performance.now() - issued);
        },
        () => {
          failed += 1;
        },
      ),
    );
    // One key per IPC message: the next arrives on a later turn.
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  await Promise.all(results);
  const totalMs = performance.now() - started;
  const after = client.terminalSocketStats();
  return {
    keys: text.length,
    httpWriteRequests: httpWrites() - httpBefore,
    socketFrames: (after?.framesSent ?? 0) - (before?.framesSent ?? 0),
    resultFrames: (after?.resultFrames ?? 0) - (before?.resultFrames ?? 0),
    failed,
    medianMs: round(percentile(latencies, 0.5)),
    p95Ms: round(percentile(latencies, 0.95)),
    maxMs: round(Math.max(0, ...latencies)),
    totalMs: round(totalMs),
  };
}

async function main(): Promise<boolean> {
  configureLogger({ level: "error" });
  const { values } = parseArgs({
    options: {
      "latency-ms": { type: "string", default: "40" },
      out: { type: "string" },
    },
  });
  const latencyMs = Number(values["latency-ms"]);
  if (!Number.isFinite(latencyMs) || latencyMs < 0) throw new Error("--latency-ms must be >= 0");

  const dir = await mkdtemp(path.join(os.tmpdir(), "ork-terminal-input-desktop-probe-"));
  const stops: Array<() => Promise<void> | void> = [];
  const counter = countTerminalWrites();
  stops.push(counter.restore);
  try {
    const rendererRoot = path.join(dir, "dist");
    await mkdir(rendererRoot);
    await writeFile(path.join(rendererRoot, "index.html"), "<div></div>");
    const grants = new ClientGrantService();
    const { token: relayGrant } = grants.issue({
      controllerId: parseBackendId("bk_command"),
      label: "Desktop terminal probe",
      ttlMs: 60_000,
    });
    const { leaf, writes, reset } = await startLeaf(rendererRoot, {
      isPortalOriginAllowed: () => false,
      noteControllerContact: () => undefined,
      authenticateGrant: (token) => grants.authenticate(token)?.expiresAt ?? null,
      onGrantRevoked: (token, close) => grants.onRevoke(token, close),
    });
    stops.push(leaf.stop);
    const command = await startCommand(rendererRoot, leaf);
    stops.push(command.stop);
    const proxy = await startLatencyProxy(leaf.url, latencyMs);
    stops.push(proxy.stop);
    const targets: Record<Route, { baseUrl: string; token: string }> = {
      direct: { baseUrl: leaf.url.origin, token: leaf.token },
      relay: {
        baseUrl: `${command.url.origin}/__orkestrator/nodes/${LEAF_NODE}`,
        token: command.token,
      },
      latency: { baseUrl: proxy.url.origin, token: leaf.token },
    };

    const runs: DesktopRun[] = [];
    for (const route of ["direct", "relay", "latency"] as const) {
      for (const transport of ["http", "websocket"] as const) {
        const { baseUrl, token } = targets[route];
        const client = new BackendHttpClient(baseUrl, token, {
          terminalWebSocket: transport === "websocket",
          ...(route === "relay" ? { relayGrant } : {}),
        });
        try {
          // A terminal mounting reads its snapshot, which opens the channel.
          await client.invoke("get_terminal_output_snapshot", { sessionId: SESSION });
          if (transport === "websocket") {
            await waitUntil(
              () => client.terminalSocketStats()?.readyChannels === 1,
              `The ${route} terminal channel did not open`,
            );
          }
          reset();
          const typed = keysFor(TYPED_KEYS);
          const burst = keysFor(BURST_KEYS, TYPED_KEYS);
          const typing = await typePhase(client, typed, TYPING_DELAY_MS, counter.count);
          const noDelay = await typePhase(client, burst, 0, counter.count);
          runs.push({
            route,
            transport,
            typing,
            noDelay,
            writesIntact: writes.join("") === typed + burst,
          });
        } finally {
          client.stopListening();
        }
      }
    }
    const output = JSON.stringify(
      {
        measuredAt: new Date().toISOString(),
        platform: `${process.platform}-${process.arch}`,
        latencyMsEachWay: latencyMs,
        loadAverage: os.loadavg().map(round),
        runs,
      },
      null,
      2,
    );
    if (values.out) await writeFile(values.out, `${output}\n`);
    else console.log(output);
    return runs.every((run) => run.writesIntact && run.typing.failed + run.noDelay.failed === 0);
  } finally {
    for (const stop of stops.reverse()) await Promise.resolve(stop()).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const ok = await main();
  process.exit(ok ? 0 : 1);
}

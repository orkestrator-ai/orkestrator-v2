import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer as createNetServer, type AddressInfo } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { retryOnAddressInUse } from "@orkestrator/protocol/testing/ports";
import { ownProcessGroup, stopProcessGroup } from "../process-cleanup";
import { recordProcessOutput } from "./electron-diagnostics";
import { electronSpecEnvironment } from "./electron-spec-environment";

const webRoot = path.resolve(import.meta.dirname, "../../apps/web");

/**
 * Starts the web package's Vite dev server for an Electron spec. Vite must
 * be given its port (`VITE_DEV_PORT`, with `strictPort`), so the gap between
 * choosing the port and Vite binding it cannot be closed: the port is chosen
 * afresh on every attempt and a port another process takes in that gap costs
 * a retry. The instance header identifies the Vite server for this attempt.
 */
export async function startVite(
  profileId: string,
  options: {
    /** A port already held on purpose, for the first attempt to lose. */
    collision?: { port: number; requestPending: Promise<void> };
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<{ vite: ChildProcess; url: string }> {
  return retryOnAddressInUse(async (attempt) => {
    const firstCollision = attempt === 1 ? options.collision : undefined;
    // Released before Vite binds it; a loss is retried with a fresh port.
    let port = firstCollision?.port;
    if (port === undefined) {
      const probe = createNetServer();
      port = await new Promise<number>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(0, "127.0.0.1", () => resolve((probe.address() as AddressInfo).port));
      });
      await new Promise<void>((resolve) => probe.close(() => resolve()));
    }
    const instance = randomUUID();
    const url = `http://127.0.0.1:${port}`;
    // In the regression case, let the blocker receive the probe before Vite
    // attempts to bind. The pipe gates the real command without a sleep.
    const viteOptions: SpawnOptions = {
      cwd: webRoot,
      detached: true,
      stdio: [firstCollision ? "pipe" : "ignore", "pipe", "pipe"],
      env: electronSpecEnvironment(process.env, {
        VITE_DEV_HOST: "127.0.0.1",
        VITE_DEV_PORT: String(port),
        VITE_ORKESTRATOR_PROFILE: profileId,
        ...options.env,
        ORKESTRATOR_RENDERER_INSTANCE: instance,
      }),
    };
    const vite = firstCollision
      ? spawn("sh", ["-c", "read -r start && exec bun run dev"], viteOptions)
      : spawn("bun", ["run", "dev"], viteOptions);
    ownProcessGroup(vite);
    if (firstCollision && vite.stdin) {
      const stdin = vite.stdin;
      // Teardown can close the pipe before the blocker sees the request.
      stdin.on("error", () => abortReadiness());
      void firstCollision.requestPending.then(() => stdin.end("\n"));
    }
    recordProcessOutput("vite", vite);
    let output = "";
    const keep = (chunk: Buffer) => {
      output = (output + chunk.toString("utf8")).slice(-8_192);
    };
    vite.stdout?.on("data", keep);
    vite.stderr?.on("data", keep);
    const closed = new Promise<void>((resolve) => vite.once("close", resolve));
    const readiness = new AbortController();
    const abortReadiness = () => readiness.abort();
    let spawnError: Error | undefined;
    vite.once("error", (error) => {
      spawnError = error;
      abortReadiness();
    });
    vite.once("exit", abortReadiness);
    const timer = setTimeout(abortReadiness, 60_000);
    const { signal } = readiness;
    try {
      while (!signal.aborted) {
        const response = await fetch(url, { signal }).catch(() => undefined);
        void response?.body?.cancel().catch(() => undefined);
        if (
          !signal.aborted &&
          response?.ok &&
          response.headers.get("x-orkestrator-renderer-instance") === instance
        ) {
          return { vite, url };
        }
        await delay(100, undefined, { signal }).catch(() => undefined);
      }
    } finally {
      clearTimeout(timer);
      vite.off("exit", abortReadiness);
    }
    await stopProcessGroup(vite);
    // The child can exit before the last stderr chunk reaches the parent.
    await closed;
    if (spawnError) throw spawnError;
    // Vite reports a taken port as "Port N is already in use"; name it the way
    // `retryOnAddressInUse` recognises.
    const inUse = /Port \d+ is already in use/i.test(output);
    throw Object.assign(
      new Error(
        `Vite was not ready on port ${port}${inUse ? " (EADDRINUSE)" : ""}; ` +
          `output ends: ${output.slice(-400)}`,
      ),
      inUse ? { code: "EADDRINUSE" } : {},
    );
  });
}

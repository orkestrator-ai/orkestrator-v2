import { constants } from "node:fs";
import { open } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  BACKEND_INSTANCE_DESCRIPTOR_FILE,
  BACKEND_INSTANCE_DESCRIPTOR_MAX_BYTES,
  parseBackendInstanceDescriptor,
} from "@orkestrator/protocol/backend-instance";
import { isPreContract } from "@orkestrator/protocol/backend-profile";
import {
  descriptorProcessRefusal,
  desktopUsesService,
} from "@orkestrator/protocol/node/standalone-service";
import { checkBackendRoute } from "./backend-hello.js";
import type { BackendHttpClient } from "./backend-process.js";

const recovery =
  "Check orkestrator service status, start or update the service for this directory, then reopen Orkestrator. To return to desktop management, run orkestrator service uninstall.";

async function readPrivateJson(file: string): Promise<unknown> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o077) !== 0 ||
      stat.size > BACKEND_INSTANCE_DESCRIPTOR_MAX_BYTES
    )
      throw new Error("Unsafe file");
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new Error("Incomplete file");
    return JSON.parse(buffer.toString("utf8"));
  } finally {
    await handle.close();
  }
}

async function descriptorIn(dataDir: string) {
  return parseBackendInstanceDescriptor(
    await readPrivateJson(path.join(dataDir, BACKEND_INSTANCE_DESCRIPTOR_FILE)),
  );
}

// Do this before first-run selection or toolchain activation. A running
// standalone instance by itself never opts a desktop in.
export async function localBackendMode(dataDir: string) {
  if (desktopUsesService(dataDir)) return "service";
  const descriptor = await descriptorIn(dataDir).catch(() => null);
  if (
    descriptor &&
    descriptor.owner !== "desktop" &&
    !(await descriptorProcessRefusal(descriptor))
  ) {
    throw new Error(
      "Another backend is using this directory. Stop it before opening the desktop, or configure unattended work with orkestrator service install --desktop.",
    );
  }
  return "desktop";
}

export async function serviceRoute(
  dataDir: string,
  signal: AbortSignal,
  expectedInstallation?: string,
) {
  try {
    if (!desktopUsesService(dataDir)) throw new Error();
    const d = await descriptorIn(dataDir);
    const url = new URL(d.url);
    if (
      d.owner !== "service" ||
      d.dataDir !== dataDir ||
      (expectedInstallation && expectedInstallation !== d.installationId) ||
      d.authFile !== path.join(dataDir, "gateway-auth.json") ||
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      !url.port ||
      url.pathname !== "/" ||
      !d.endpoints?.some((e) => e.role === "control" && e.url === d.url) ||
      (await descriptorProcessRefusal(d))
    )
      throw new Error();
    const { token } = (await readPrivateJson(d.authFile)) as { token?: unknown };
    if (typeof token !== "string" || token.length < 16 || token.length > 1024) throw new Error();
    const { hello } = await checkBackendRoute(d.url, token, { timeoutMs: 4000, signal });
    if (
      hello.installationId !== d.installationId ||
      hello.generation !== d.generation ||
      hello.endpointRole !== "control" ||
      isPreContract(hello)
    )
      throw new Error();
    return {
      url: d.url,
      token,
      installation: d.installationId,
      generation: d.generation,
      // The desktop web client panel and machine handover require HTTPS.
      webUrl: d.browserUrl && new URL(d.browserUrl).protocol === "https:" ? d.browserUrl : null,
    };
  } catch {
    signal.throwIfAborted();
    throw new Error(
      `The local service is unavailable, incompatible or could not be verified. ${recovery}`,
    );
  }
}

// An ephemeral control port may be reassigned at restart. Park every stream
// before rediscovery. Only retry the read-only handshake, never an invocation.
export function listenToService(
  client: BackendHttpClient,
  dataDir: string,
  route: Awaited<ReturnType<typeof serviceRoute>>,
  onEvent: (event: string, payload: unknown) => void,
  onLost: (error: Error) => void,
  onRestart?: () => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let generation = route.generation;
  async function reconnect() {
    for (let attempt = 0; ; attempt++) {
      await delay(Math.min(250 * 2 ** attempt, 4000), undefined, { signal });
      try {
        const next = await serviceRoute(dataDir, signal, route.installation);
        signal.throwIfAborted();
        const preserveCursor = generation === next.generation;
        generation = next.generation;
        client.retarget(next.url, next.token, { preserveCursor, serviceWebUrl: next.webUrl });
        if (!preserveCursor) onRestart?.();
        return;
      } catch (error) {
        if (signal.aborted || attempt >= 16) throw error;
      }
    }
  }
  client.listen(onEvent, {
    onStreamState(state) {
      if (state === "open" || signal.aborted || client.isSuspended) return;
      client.suspend();
      void reconnect().catch(() => {
        if (!signal.aborted) onLost(new Error(`The local service disconnected. ${recovery}`));
      });
    },
  });
  return () => {
    controller.abort();
    if (!client.isSuspended) client.suspend();
  };
}

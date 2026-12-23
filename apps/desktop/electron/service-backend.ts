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
  readDatabaseUpgrade,
  standaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";
import type { DatabaseUpgradeListener } from "@orkestrator/protocol/backend-startup";
import { checkBackendRoute } from "./backend-hello.js";
import type { BackendHttpClient } from "./backend-process.js";
import { STARTUP_LIMITS, StartupDeadline, upgradeTimeoutError } from "./startup-deadline.js";
import type { StartupLimits } from "./startup-deadline.js";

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
// standalone instance by itself never opts a desktop in. Only a verified
// service or foreground owner is refused here; a descriptor with no owner
// comes from an earlier release (a desktop still draining after an upgrade,
// or a pre-lock standalone backend), which the child's own ownership fence
// waits for or refuses.
export async function localBackendMode(dataDir: string): Promise<"service" | "desktop"> {
  if (desktopUsesService(dataDir)) return "service";
  const descriptor = await descriptorIn(dataDir).catch(() => null);
  if (
    (descriptor?.owner === "service" || descriptor?.owner === "foreground") &&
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

/** How often a desktop waiting for the service's database upgrade looks again. */
const UPGRADE_POLL_MS = 250;

/**
 * {@link serviceRoute}, but a service that is upgrading its database is waited
 * for, and after the upgrade gets the normal limit to become ready. One that is
 * unavailable for any other reason is refused at once. The limit that passes
 * first decides the error, whatever the service reports by the next look.
 */
export async function awaitServiceRoute(
  dataDir: string,
  signal: AbortSignal,
  options: { limits?: StartupLimits; onDatabaseUpgrade?: DatabaseUpgradeListener } = {},
) {
  const layout = standaloneLayout(dataDir);
  if (!readDatabaseUpgrade(layout)) return serviceRoute(dataDir, signal);
  const limits = options.limits ?? STARTUP_LIMITS;
  let expired = null as "ready" | "upgrade" | null;
  let unavailable: unknown;
  const deadline = new StartupDeadline(limits, (limit) => {
    expired = limit;
  });
  let reported = "";
  try {
    for (;;) {
      if (expired === "upgrade") throw upgradeTimeoutError(limits, layout.logs);
      // The readiness limit only runs while the route is being tried below.
      if (expired === "ready") throw unavailable;
      const progress = readDatabaseUpgrade(layout);
      deadline.setUpgrading(progress !== null);
      if (JSON.stringify(progress) !== reported) {
        reported = JSON.stringify(progress);
        options.onDatabaseUpgrade?.(progress);
      }
      if (!progress) {
        try {
          return await serviceRoute(dataDir, signal);
        } catch (error) {
          if (signal.aborted || expired) throw error;
          unavailable = error;
        }
      }
      await delay(UPGRADE_POLL_MS, undefined, { signal });
    }
  } finally {
    deadline.cancel();
  }
}

export interface ServiceRetryPolicy {
  /** Wait before the attempt after `failures` consecutive failed ones. */
  delayMs(failures: number): number;
  /** Consecutive failed attempts after which the loss is reported. */
  lossAfter: number;
}

/** About a minute of backoff before the loss is reported; retries continue at the cap. */
export const SERVICE_RETRY_POLICY: ServiceRetryPolicy = {
  delayMs: (failures) => Math.min(250 * 2 ** failures, 4000),
  lossAfter: 16,
};

// An ephemeral control port may be reassigned at restart. Park every stream
// before rediscovery. Only retry the read-only handshake, never an invocation.
//
// Only an open event stream counts as recovery: a hello that succeeds while
// the stream keeps failing carries the failure count across retargets, so the
// backoff keeps growing and the loss is reported. Retrying never gives up
// while the desktop stays attached; `onRecovered` follows a reported loss once
// the stream opens again. Detaching (the returned function) stops it.
export function listenToService(
  client: BackendHttpClient,
  dataDir: string,
  route: Awaited<ReturnType<typeof serviceRoute>>,
  onEvent: (event: string, payload: unknown) => void,
  onLost: (error: Error) => void,
  onRestart?: () => void,
  onRecovered?: () => void,
  policy: ServiceRetryPolicy = SERVICE_RETRY_POLICY,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let generation = route.generation;
  let failures = 0;
  let lost = false;
  const reportLost = () => {
    if (lost || signal.aborted || failures < policy.lossAfter) return;
    lost = true;
    onLost(new Error(`The local service disconnected. ${recovery}`));
  };
  async function reconnect() {
    for (;;) {
      await delay(policy.delayMs(failures), undefined, { signal });
      failures++;
      try {
        const next = await serviceRoute(dataDir, signal, route.installation);
        signal.throwIfAborted();
        const preserveCursor = generation === next.generation;
        // A route that moved needs the same rebinding as a restart: Local
        // windows hold the old origin until they are told to move.
        const moved = new URL(next.url).origin !== client.origin;
        generation = next.generation;
        client.retarget(next.url, next.token, { preserveCursor, serviceWebUrl: next.webUrl });
        if (!preserveCursor || moved) onRestart?.();
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        reportLost();
      }
    }
  }
  client.listen(onEvent, {
    onStreamState(state) {
      if (signal.aborted) return;
      if (state === "open") {
        failures = 0;
        if (lost) {
          lost = false;
          onRecovered?.();
        }
        return;
      }
      if (client.isSuspended) return;
      reportLost();
      client.suspend();
      void reconnect().catch(() => undefined);
    },
  });
  return () => {
    controller.abort();
    if (!client.isSuspended) client.suspend();
  };
}

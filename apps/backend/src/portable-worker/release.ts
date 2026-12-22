/**
 * The backend half of `ork-worker update`. It activates the release bundled in
 * the worker image through the same layout, links and lock the standalone
 * self-updater uses, so the launcher's own readiness evidence and rollback
 * apply. A journal lets the host undo the activation when the new container
 * fails for another reason, or when the update was interrupted.
 *
 * `activate` and `restore` run in a one-off container while no worker runs:
 * `ork-worker` first stops or removes the worker and any earlier step, and
 * the step's fixed container name admits one at a time.
 */
import { cp, mkdir, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import {
  BACKEND_INSTANCE_DESCRIPTOR_FILE,
  parseBackendInstanceDescriptor,
} from "@orkestrator/protocol/backend-instance";
import {
  activateRelease,
  installLauncher,
  isNewerVersion,
  linkedVersion,
  pointLink,
  readLauncherState,
  readReleaseManifest,
  readStartupFailure,
  releaseDirectory,
  withActivationLock,
  withdrawRestart,
  type StandaloneLayout,
} from "@orkestrator/protocol/node/standalone-service";
import { workerSession } from "../core/portable-worker.js";

const VERSION = /^\d+\.\d+\.\d+(?:-(?:alpha|beta)(?:\.\d+)?)?$/;
export const WORKER_GATEWAY = "http://127.0.0.1:38443/__orkestrator/";

interface UpdateJournal {
  /** The host's update; another update's journal is never replayed. */
  id: string;
  from: string;
  to: string;
  /** What `previous` named before, or null. */
  previous: string | null;
}

const journalFile = (layout: StandaloneLayout) => path.join(layout.root, "worker-update.json");

function readJournal(layout: StandaloneLayout): UpdateJournal | null {
  try {
    const value = JSON.parse(readFileSync(journalFile(layout), "utf8")) as Partial<UpdateJournal>;
    if (typeof value.id !== "string" || !VERSION.test(value.from ?? "")) return null;
    if (!VERSION.test(value.to ?? "")) return null;
    if (value.previous !== null && !VERSION.test(value.previous ?? "")) return null;
    return value as UpdateJournal;
  } catch {
    return null;
  }
}

function writePrivateJson(file: string, value: unknown): void {
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * Earlier boots of `version` belong to an earlier update. Counted again they
 * would make the launcher roll it back at once, or never.
 */
function forgetBoots(layout: StandaloneLayout, version: string): void {
  const state = readLauncherState(layout);
  delete state.bootAttempts[version];
  if (state.lastReadyVersion === version) state.lastReadyVersion = null;
  if (state.bootFailure?.version === version) state.bootFailure = null;
  writePrivateJson(layout.stateFile, state);
}

/** The release `current` names, or null before the first boot seeded one. */
export function activeRelease(layout: StandaloneLayout): string | null {
  const version = linkedVersion(layout.current);
  return version && VERSION.test(version) ? version : null;
}

/**
 * Makes the image's bundled release current unless the installed one is the
 * same or newer. Returns the version the next boot must bring up.
 */
export async function activateBundled(
  layout: StandaloneLayout,
  seed: string,
  id: string,
): Promise<string> {
  const bundled = readReleaseManifest(seed)?.version;
  if (!bundled || !VERSION.test(bundled)) throw new Error("The image has no usable release.");
  // The first boot seeds an empty volume from the same image.
  if (!activeRelease(layout)) return bundled;
  return withActivationLock(layout, async () => {
    const from = activeRelease(layout);
    if (!from) return bundled;
    if (!isNewerVersion(bundled, from)) return from;
    // Always from the verified image. A directory that an earlier attempt left
    // under this name can have an intact manifest and damaged files.
    const target = releaseDirectory(layout, bundled);
    await mkdir(layout.releases, { recursive: true });
    const staging = await mkdtemp(path.join(layout.releases, `.staging-${bundled}-`));
    try {
      await cp(seed, staging, { recursive: true, verbatimSymlinks: true });
      await rm(target, { recursive: true, force: true });
      await rename(staging, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
    writePrivateJson(journalFile(layout), {
      id,
      from,
      to: bundled,
      previous: linkedVersion(layout.previous),
    } satisfies UpdateJournal);
    forgetBoots(layout, bundled);
    await withdrawRestart(layout);
    await installLauncher(layout, target);
    // Like the self-updater on a worker: the image owns the runtime, so
    // service.json stays as it is.
    await activateRelease(layout, bundled);
    return bundled;
  });
}

/**
 * Undoes this update's activation. Safe to repeat, also after the launcher
 * already rolled back. A release installed since then is left alone.
 */
export async function restoreActivation(
  layout: StandaloneLayout,
  id: string,
): Promise<string | null> {
  return withActivationLock(layout, async () => {
    const journal = readJournal(layout);
    const current = activeRelease(layout);
    if (!journal || journal.id !== id) return current;
    if (current !== journal.to && current !== journal.from) return current;
    await pointLink(layout.current, releaseDirectory(layout, journal.from));
    if (journal.previous) {
      await pointLink(layout.previous, releaseDirectory(layout, journal.previous));
    } else {
      await rm(layout.previous, { force: true });
    }
    await installLauncher(layout, releaseDirectory(layout, journal.from));
    forgetBoots(layout, journal.to);
    await withdrawRestart(layout);
    await rm(journalFile(layout), { force: true });
    return journal.from;
  });
}

export interface WorkerPaths {
  layout: StandaloneLayout;
  dataDir: string;
  /** Holds this boot's `gateway-auth.json`, written before the launcher starts. */
  runtime: string;
}

export function readRuntimeToken(runtime: string): string | null {
  try {
    const { token } = JSON.parse(readFileSync(path.join(runtime, "gateway-auth.json"), "utf8"));
    return workerSession(token) ? token : null;
  } catch {
    return null;
  }
}

/** Whether `version` published its descriptor and answers as itself. */
async function answers(paths: WorkerPaths, version: string, gateway: string): Promise<boolean> {
  try {
    const descriptor = parseBackendInstanceDescriptor(
      JSON.parse(readFileSync(path.join(paths.dataDir, BACKEND_INSTANCE_DESCRIPTOR_FILE), "utf8")),
    );
    if (descriptor.appVersion !== version) return false;
    const token = readRuntimeToken(paths.runtime);
    if (!token) return false;
    const response = await fetch(new URL("hello", gateway), {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    // Generation, not just version: a descriptor an unclean stop left behind
    // names the previous boot's backend.
    const hello = (await response.json()) as { appVersion?: unknown; generation?: unknown };
    return hello.appVersion === version && hello.generation === descriptor.generation;
  } catch {
    return false;
  }
}

/**
 * Waits until `version` serves this boot. False as soon as the launcher rolled
 * it back or gave up on it, and at the deadline.
 */
export async function waitForRelease(
  paths: WorkerPaths,
  version: string,
  options: { timeoutMs: number; pollMs?: number; gateway?: string },
): Promise<boolean> {
  const deadline = Date.now() + options.timeoutMs;
  const booted = await stat(path.join(paths.runtime, "gateway-auth.json")).then(
    (file) => file.mtimeMs,
    () => 0,
  );
  for (;;) {
    if (activeRelease(paths.layout) !== version) return false;
    if (await answers(paths, version, options.gateway ?? WORKER_GATEWAY)) return true;
    if (readStartupFailure(paths.layout, version, booted)) return false;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 1_000));
  }
}

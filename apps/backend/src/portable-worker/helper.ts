/**
 * The worker's side of the optional update helper, a container on the Docker
 * host that holds the host's Docker socket. The worker cannot reach it. The
 * helper runs `worker-helper` (`docker/portable/worker-helper`) in the worker
 * through `docker exec`, which exchanges two files in the private runtime
 * directory: `status`, the helper's report, and `request`, the only thing the
 * worker can say. A request holds an ID and whether the worker may restart for
 * it yet. The helper chooses the release itself.
 */
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { HOST_MAINTENANCE_LIMITS, isHostVersion } from "@orkestrator/protocol/host-maintenance";
import { readReleaseManifest } from "@orkestrator/protocol/node/standalone-service";
import { PORTABLE_RUNTIME } from "../core/portable-worker.js";

/** The release that the image ships. */
export const SEED = "/opt/seed";

/** The helper reports at least every 25 seconds, except while it is replaced. */
const STATUS_MAX_AGE_MS = 90_000;
const STATUS_MAX_BYTES = 4096;
const REQUEST_MAX_BYTES = 200;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;

const STATES = [
  "preparing",
  "ready",
  "current",
  "updating",
  "finishing",
  "succeeded",
  "failed",
] as const;
export type HelperRequestState = (typeof STATES)[number];

export interface HelperStatus {
  /** The last request the helper worked on, or null. */
  request: {
    id: string;
    state: HelperRequestState;
    version: string | null;
    message: string | null;
  } | null;
}

export interface UpdateHelperLink {
  /** What the helper last reported, or null when none is in contact. */
  status(): HelperStatus | null;
  /** Asks for an update. With `restart`, the worker may be replaced now. */
  ask(id: string, restart: boolean): void;
  /** Withdraws what was asked: only this request when `id` is given. */
  clear(id?: string): void;
  /** For the maintenance snapshot. */
  reading(): { containerVersion: string | null; helper: boolean };
}

export function createUpdateHelperLink(
  options: { runtime?: string; seed?: string; now?: () => number } = {},
): UpdateHelperLink {
  const directory = path.join(options.runtime ?? PORTABLE_RUNTIME, "helper");
  const statusFile = path.join(directory, "status");
  const requestFile = path.join(directory, "request");
  const now = options.now ?? Date.now;
  // The image does not change under a running container.
  const bundled = readReleaseManifest(options.seed ?? SEED)?.version;
  const containerVersion = isHostVersion(bundled) ? bundled : null;

  function status(): HelperStatus | null {
    let lines: string[];
    try {
      const file = lstatSync(statusFile);
      if (!file.isFile() || file.size > STATUS_MAX_BYTES) return null;
      if (Math.abs(now() - file.mtimeMs) > STATUS_MAX_AGE_MS) return null;
      lines = readFileSync(statusFile, "utf8").split("\n");
    } catch {
      return null;
    }
    const [id = "", state = "", version = "", message = ""] = lines;
    if (!REQUEST_ID.test(id) || !STATES.includes(state as HelperRequestState)) {
      return { request: null };
    }
    return {
      request: {
        id,
        state: state as HelperRequestState,
        version: isHostVersion(version) ? version : null,
        message: message.trim().slice(0, HOST_MAINTENANCE_LIMITS.errorMaxChars) || null,
      },
    };
  }

  /** The ID that the request file asks for now. */
  function requested(): string | null {
    try {
      const file = lstatSync(requestFile);
      if (!file.isFile() || file.size > REQUEST_MAX_BYTES) return null;
      return /^update=(\S+) /.exec(readFileSync(requestFile, "utf8"))?.[1] ?? null;
    } catch {
      return null;
    }
  }

  return {
    status,
    ask(id, restart) {
      if (!REQUEST_ID.test(id)) throw new Error("The update request has no usable ID");
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const staged = path.join(directory, `.request.${process.pid}`);
      writeFileSync(staged, `update=${id} restart=${restart ? "yes" : "no"}\n`, { mode: 0o600 });
      renameSync(staged, requestFile);
    },
    clear(id) {
      if (id !== undefined && requested() !== id) return;
      rmSync(requestFile, { force: true });
    },
    reading: () => ({ containerVersion, helper: status() !== null }),
  };
}

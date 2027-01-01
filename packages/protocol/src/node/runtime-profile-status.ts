/**
 * The development-profile status manifest contract (`dev:status`), shared by
 * the desktop launcher that writes it and the `orkestrator` client that reads
 * it to find an isolated backend. Pure: no Electron, no repository paths.
 */
import os from "node:os";
import path from "node:path";

/** Directory slug of the application's data roots. */
export const RUNTIME_APP_SLUG = "orkestrator-v2";

export type RuntimeFlavor = "production" | "development" | "agent-test";

export type RuntimeProcessName = "launcher" | "vite" | "electron" | "backend";

/**
 * How far a starting profile's launcher is with the tools it downloads before
 * Electron. Present only while it downloads: a reader that times startup leaves
 * this time out, because it depends on the network link and not on the app.
 */
export type RuntimeToolDownload = {
  /** The tools still being fetched, for example `codex`. */
  tools: string[];
  bytesReceived: number;
  bytesTotal: number;
};

/**
 * When each process started, in epoch milliseconds, and on Linux its exact
 * identity (`linuxProcessIdentity`: boot id and start ticks), which neither a
 * clock correction nor a reused PID can match by accident. The identities sit
 * in here and not in a field of their own because readers released before them
 * refuse a manifest with a top-level field they do not know, and would then
 * take a running profile for a missing one.
 */
export type RuntimeProcessStartTimes = Partial<Record<RuntimeProcessName, number>> & {
  linuxIdentities?: Partial<Record<RuntimeProcessName, string>>;
};

export type RuntimeStatusManifest = {
  version: 1;
  status: "starting" | "ready" | "stopping" | "stopped" | "failed";
  profile: string;
  flavor: RuntimeFlavor;
  dataDir: string;
  testProject?: string;
  electronTitle: string;
  rendererUrl: string;
  browserUrl?: string;
  authFile?: string;
  logDir: string;
  statusPath: string;
  startedAt: string;
  updatedAt: string;
  error?: string;
  toolDownload?: RuntimeToolDownload;
  pids: Partial<Record<RuntimeProcessName, number>>;
  processStartTimes: RuntimeProcessStartTimes;
};

const RUNTIME_STATUS_KEYS = new Set([
  "version",
  "status",
  "profile",
  "flavor",
  "dataDir",
  "testProject",
  "electronTitle",
  "rendererUrl",
  "browserUrl",
  "authFile",
  "logDir",
  "statusPath",
  "startedAt",
  "updatedAt",
  "error",
  "toolDownload",
  "pids",
  "processStartTimes",
]);

/** A byte count JSON can carry exactly. */
const isByteCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The progress a manifest reports, or `undefined` when it is absent or malformed. */
function parseToolDownload(value: unknown): RuntimeToolDownload | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { tools, bytesReceived, bytesTotal } = value as Record<string, unknown>;
  if (!Array.isArray(tools) || !tools.every((tool) => typeof tool === "string")) return undefined;
  if (!isByteCount(bytesReceived) || !isByteCount(bytesTotal) || bytesReceived > bytesTotal)
    return undefined;
  return { tools, bytesReceived, bytesTotal };
}

/**
 * Checks a manifest read from disk. Download progress is only informative, so
 * a malformed one is left out and the rest of the status still reads.
 */
export function parseRuntimeStatusManifest(value: unknown): RuntimeStatusManifest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Runtime status must be an object");
  }
  const candidate = value as Record<string, unknown>;
  for (const key of Object.keys(candidate)) {
    if (!RUNTIME_STATUS_KEYS.has(key))
      throw new Error(`Runtime status contains unsupported field: ${key}`);
  }
  if (
    candidate.version !== 1 ||
    !["starting", "ready", "stopping", "stopped", "failed"].includes(String(candidate.status)) ||
    typeof candidate.profile !== "string" ||
    typeof candidate.statusPath !== "string" ||
    typeof candidate.pids !== "object" ||
    candidate.pids === null ||
    typeof candidate.processStartTimes !== "object" ||
    candidate.processStartTimes === null
  ) {
    throw new Error("Runtime status format is invalid");
  }
  const { toolDownload: reported, ...manifest } = candidate;
  const toolDownload = parseToolDownload(reported);
  return { ...manifest, ...(toolDownload ? { toolDownload } : {}) } as RuntimeStatusManifest;
}

export function normalizeRuntimeProfileId(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "")
    .replace(/[-_.]{2,}/g, "-")
    .slice(0, 48);
  if (!normalized || normalized === "." || normalized === "..") {
    throw new Error("Development profile names must contain a letter or number");
  }
  return normalized;
}

export type RuntimeProfileRoots = {
  developmentRoot: string;
  productionDataDir: string;
  homeDir: string;
};

export function defaultRuntimeProfileRoots(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): RuntimeProfileRoots {
  if (platform === "darwin") {
    const appSupport = path.join(homeDir, "Library", "Application Support");
    return {
      developmentRoot: path.join(appSupport, `${RUNTIME_APP_SLUG}-dev`),
      productionDataDir: path.join(appSupport, RUNTIME_APP_SLUG),
      homeDir,
    };
  }
  if (platform === "win32") {
    throw new Error("Orkestrator development profiles support macOS and Linux only");
  }
  const configRoot = env.XDG_CONFIG_HOME ?? path.join(homeDir, ".config");
  return {
    developmentRoot: path.join(configRoot, `${RUNTIME_APP_SLUG}-dev`),
    productionDataDir: path.join(configRoot, RUNTIME_APP_SLUG),
    homeDir,
  };
}

/** Where `dev:test --profile <name>` publishes its status manifest. */
export function runtimeProfileStatusPath(
  developmentRoot: string,
  profileName: string,
): { id: string; profileRoot: string; statusPath: string } {
  const id = normalizeRuntimeProfileId(profileName);
  const profileRoot = path.resolve(developmentRoot, "profiles", id);
  return { id, profileRoot, statusPath: path.join(profileRoot, "runtime", "status.json") };
}

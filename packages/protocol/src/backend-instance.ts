/**
 * The installed-instance descriptor a running backend publishes in its data
 * directory once it is ready, so an operator client can find that exact
 * instance without scanning ports or reading development manifests.
 *
 * It names the endpoint and the private credential file; it never contains
 * the credential itself. `installationId` is stable for one data directory
 * (a copied directory mints a new one); `generation` changes on every start,
 * which is how a client detects a restarted or replaced process.
 */

export const BACKEND_INSTANCE_DESCRIPTOR_FILE = "backend-instance.json";
export const BACKEND_INSTANCE_DESCRIPTOR_TYPE = "orkestrator-backend-instance";
export const BACKEND_INSTANCE_DESCRIPTOR_MAX_BYTES = 16 * 1024;
export const BACKEND_INSTANCE_MAX_ENDPOINTS = 8;

/**
 * One listener a local client may reach. `control` is the loopback control
 * listener (it also serves maintenance routes); `client` serves only the
 * ordinary authenticated client API and is the only role an SSH forward may
 * target.
 */
export interface BackendInstanceEndpoint {
  role: "control" | "client";
  url: string;
}

/**
 * The backend's Control MCP listener. Only the default data directory's
 * backend binds the fixed port; any other takes an ephemeral one, so local
 * clients read it here. The descriptor is rewritten when `running` changes.
 */
export interface BackendInstanceControlMcp {
  running: boolean;
  /** The listener when running; the fixed URL it is retrying otherwise. */
  url?: string;
}

export interface BackendInstanceDescriptor {
  version: 1;
  type: typeof BACKEND_INSTANCE_DESCRIPTOR_TYPE;
  installationId: string;
  generation: string;
  /** Absent on older releases. Never infer service ownership from a port. */
  owner?: "desktop" | "service" | "foreground";
  pid: number;
  startedAt: string;
  /** Linux boot ID and start ticks; stable across wall-clock changes. */
  processIdentity?: string;
  /** Primary gateway URL (the loopback control listener when one exists). */
  url: string;
  /** Browser/remote listener URL, when one is serving. */
  browserUrl?: string;
  /**
   * Loopback listeners by role (additive; older descriptors omit it). At most
   * {@link BACKEND_INSTANCE_MAX_ENDPOINTS} entries.
   */
  endpoints?: BackendInstanceEndpoint[];
  /** The Control MCP endpoint (additive; absent when it is disabled or on older backends). */
  controlMcp?: BackendInstanceControlMcp;
  /** Absolute path of the mode-0600 gateway credential file. */
  authFile: string;
  /** Absolute data directory this backend owns. */
  dataDir: string;
  appVersion: string;
  publicApiSchemaVersion: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}

function parseEndpoints(value: unknown): BackendInstanceEndpoint[] {
  if (!Array.isArray(value) || value.length > BACKEND_INSTANCE_MAX_ENDPOINTS) {
    throw new Error("Backend instance descriptor field is invalid: endpoints");
  }
  return value.map((entry) => {
    if (
      !isRecord(entry) ||
      (entry.role !== "control" && entry.role !== "client") ||
      !isHttpUrl(entry.url)
    ) {
      throw new Error("Backend instance descriptor field is invalid: endpoints");
    }
    return { role: entry.role, url: entry.url };
  });
}

function parseControlMcp(value: unknown): BackendInstanceControlMcp {
  if (
    !isRecord(value) ||
    typeof value.running !== "boolean" ||
    (value.url !== undefined && !isHttpUrl(value.url))
  ) {
    throw new Error("Backend instance descriptor field is invalid: controlMcp");
  }
  return {
    running: value.running,
    ...(value.url !== undefined ? { url: value.url as string } : {}),
  };
}

/** Strict parse; throws a content-free message on any mismatch. */
export function parseBackendInstanceDescriptor(value: unknown): BackendInstanceDescriptor {
  if (!isRecord(value)) throw new Error("Backend instance descriptor must be an object");
  if (value.version !== 1 || value.type !== BACKEND_INSTANCE_DESCRIPTOR_TYPE) {
    throw new Error("Backend instance descriptor has an unsupported version");
  }
  const text = (key: string, max = 512): string => {
    const field = value[key];
    if (typeof field !== "string" || field.length === 0 || field.length > max) {
      throw new Error(`Backend instance descriptor field is invalid: ${key}`);
    }
    return field;
  };
  if (!Number.isSafeInteger(value.pid) || (value.pid as number) <= 0) {
    throw new Error("Backend instance descriptor field is invalid: pid");
  }
  if (!isHttpUrl(value.url)) throw new Error("Backend instance descriptor field is invalid: url");
  if (value.browserUrl !== undefined && !isHttpUrl(value.browserUrl)) {
    throw new Error("Backend instance descriptor field is invalid: browserUrl");
  }
  const endpoints = value.endpoints === undefined ? undefined : parseEndpoints(value.endpoints);
  const controlMcp = value.controlMcp === undefined ? undefined : parseControlMcp(value.controlMcp);
  if (
    !Number.isSafeInteger(value.publicApiSchemaVersion) ||
    (value.publicApiSchemaVersion as number) < 1
  ) {
    throw new Error("Backend instance descriptor field is invalid: publicApiSchemaVersion");
  }
  const authFile = text("authFile", 4096);
  const dataDir = text("dataDir", 4096);
  if (!authFile.startsWith("/") || !dataDir.startsWith("/")) {
    throw new Error("Backend instance descriptor paths must be absolute");
  }
  return {
    version: 1,
    type: BACKEND_INSTANCE_DESCRIPTOR_TYPE,
    installationId: text("installationId", 200),
    generation: text("generation", 200),
    ...(value.owner === "desktop" || value.owner === "service" || value.owner === "foreground"
      ? { owner: value.owner }
      : {}),
    pid: value.pid as number,
    startedAt: text("startedAt", 64),
    ...(value.processIdentity !== undefined
      ? { processIdentity: text("processIdentity", 128) }
      : {}),
    url: value.url,
    ...(value.browserUrl !== undefined ? { browserUrl: value.browserUrl as string } : {}),
    ...(endpoints !== undefined ? { endpoints } : {}),
    ...(controlMcp !== undefined ? { controlMcp } : {}),
    authFile,
    dataDir,
    appVersion: text("appVersion", 64),
    publicApiSchemaVersion: value.publicApiSchemaVersion as number,
  };
}

/** A boot-relative Linux identity, or null for malformed procfs data. */
export function linuxProcessIdentity(bootId: string, stat: string): string | null {
  const boot = bootId.trim();
  const close = stat.lastIndexOf(")");
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(boot) || close < 0)
    return null;
  const ticks = stat
    .slice(close + 2)
    .split(" ")
    .at(19);
  if (!ticks || !/^\d+$/.test(ticks) || !Number.isSafeInteger(Number(ticks))) return null;
  return `${boot}:${ticks}`;
}

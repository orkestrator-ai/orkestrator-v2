import { portableWorker, PORTABLE_RUNTIME, workerSession } from "./core/portable-worker.js";
import * as support from "./gateway-support-core.js";
import { DrainRateEstimator } from "./gateway-drain-rate.js";
import { GATEWAY_LOGIN_CONTENT_SECURITY_POLICY } from "@orkestrator/protocol/renderer-content-security-policy";
import { MAX_CODED_INVOKE_BODY_RATIO } from "@orkestrator/protocol/backend-profile";
import {
  API_PREFIX,
  GATEWAY_AUTH_COOKIE_NAMES,
  GatewayTokenValidationError,
  InvalidRequestBodyError,
  MAX_JSON_BODY_BYTES,
  RequestBodyTooLargeError,
  UnsupportedRequestEncodingError,
  gunzipAsync,
  createStreamingGzip,
  getGatewayTokenValidationError,
  mkdir,
  normalizeGatewayToken,
  path,
  randomBytes,
  readFile,
  rename,
  rm,
  timingSafeEqual,
  writeFile,
} from "./gateway-support-core.js";
type IncomingHttpHeaders = support.IncomingHttpHeaders;
type IncomingMessage = support.IncomingMessage;
type OutgoingHttpHeaders = support.OutgoingHttpHeaders;
type ServerResponse = support.ServerResponse;
type NetworkInterfaceInfo = support.NetworkInterfaceInfo;
type Transform = support.Transform;
type GatewayTokenSettings = support.GatewayTokenSettings;
type WebClientStatus = support.WebClientStatus;
type BackendInvoker = support.BackendInvoker;
type NetworkInterfaceMap = support.NetworkInterfaceMap;
type ListenerKind = support.ListenerKind;
type GatewayRouteKey = support.GatewayRouteKey;
type GatewayCompressionMode = support.GatewayCompressionMode;
type GatewayStartInfo = support.GatewayStartInfo;
type OrkestratorGatewayOptions = support.OrkestratorGatewayOptions;
type StaticCompressionEncoding = support.StaticCompressionEncoding;
type StaticContentEncoding = support.StaticContentEncoding;
type CompressionEncoding = support.CompressionEncoding;
type ContentEncoding = support.ContentEncoding;
type StaticCompressionOutcome = support.StaticCompressionOutcome;
type GatewayRouteMetrics = support.GatewayRouteMetrics;
type GatewayCommandMetrics = support.GatewayCommandMetrics;
type GatewayEventMetrics = support.GatewayEventMetrics;
type GatewayStreamMetrics = support.GatewayStreamMetrics;
type GatewayReplayMetrics = support.GatewayReplayMetrics;
type GatewayCompressionMetrics = support.GatewayCompressionMetrics;
type GatewayClientBootReport = support.GatewayClientBootReport;
type GatewayRouteSample = support.GatewayRouteSample;
type GatewayRequestMetrics = support.GatewayRequestMetrics;
type DynamicCompressionBufferBudgetSnapshot = support.DynamicCompressionBufferBudgetSnapshot;
type ResponseCompressionContext = support.ResponseCompressionContext;
type PreparedBody = support.PreparedBody;
type DynamicBodyCompressor = support.DynamicBodyCompressor;
type GatewayReconcileReason = support.GatewayReconcileReason;
export type GatewaySupportLayerTypes = [
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
  NetworkInterfaceInfo,
  Transform,
  GatewayTokenSettings,
  WebClientStatus,
  BackendInvoker,
  NetworkInterfaceMap,
  ListenerKind,
  GatewayRouteKey,
  GatewayCompressionMode,
  GatewayStartInfo,
  OrkestratorGatewayOptions,
  StaticCompressionEncoding,
  StaticContentEncoding,
  CompressionEncoding,
  ContentEncoding,
  StaticCompressionOutcome,
  GatewayRouteMetrics,
  GatewayCommandMetrics,
  GatewayEventMetrics,
  GatewayStreamMetrics,
  GatewayReplayMetrics,
  GatewayCompressionMetrics,
  GatewayClientBootReport,
  GatewayRouteSample,
  GatewayRequestMetrics,
  DynamicCompressionBufferBudgetSnapshot,
  ResponseCompressionContext,
  PreparedBody,
  DynamicBodyCompressor,
  GatewayReconcileReason,
];
export function getCookie(headers: IncomingHttpHeaders, name: string): string | null {
  const cookieHeader = headers.cookie;
  if (!cookieHeader) return null;
  for (const cookie of cookieHeader.split(";")) {
    const [rawKey, ...rawValue] = cookie.trim().split("=");
    if (rawKey === name) {
      try {
        return decodeURIComponent(rawValue.join("="));
      } catch {
        // A malformed cookie is an invalid credential, not a server error.
        return null;
      }
    }
  }
  return null;
}

export function getBearerToken(headers: IncomingHttpHeaders): string | null {
  const authorization = headers.authorization;
  if (!authorization) return null;
  const [scheme, ...rest] = authorization.split(/\s+/);
  if (scheme?.toLowerCase() !== "bearer") return null;
  const token = rest.join(" ").trim();
  return token.length > 0 ? token : null;
}

export function tokenMatches(actual: string, candidate: string | null): boolean {
  if (!candidate) return false;
  const actualBytes = Buffer.from(actual);
  const candidateBytes = Buffer.from(candidate);
  return (
    actualBytes.length === candidateBytes.length && timingSafeEqual(actualBytes, candidateBytes)
  );
}

export function authFilePath(dataDir: string): string {
  return path.join(dataDir, "gateway-auth.json");
}

/**
 * A portable worker's supervisor puts this boot's gateway credential in its
 * private tmpfs, from the copy it keeps on the volume when that is usable
 * (`portable-worker/identity.ts`). Fail closed when it is missing or is not a
 * worker session: the backend never mints one or reads the volume's copy.
 */
export async function loadPortableGatewayToken(
  directory = PORTABLE_RUNTIME,
): Promise<GatewayTokenSettings & { authFile: string }> {
  const authFile = path.join(directory, "gateway-auth.json");
  const token = await readFile(authFile, "utf8")
    .then((raw) => JSON.parse(raw).token)
    .catch(() => null);
  if (!workerSession(token))
    throw new Error("Missing portable worker session. Restart the worker.");
  return { token, authFile, editable: false, source: "file" };
}

export async function loadOrCreateGatewayToken(
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
  portableRuntimeDir = PORTABLE_RUNTIME,
): Promise<GatewayTokenSettings & { authFile: string }> {
  if (portableWorker(env)) return loadPortableGatewayToken(portableRuntimeDir);
  const authFile = authFilePath(dataDir);
  const envToken = env.ORKESTRATOR_GATEWAY_TOKEN?.trim();
  if (envToken) {
    try {
      return {
        token: normalizeGatewayToken(envToken),
        authFile,
        editable: false,
        source: "environment",
      };
    } catch (error) {
      if (error instanceof GatewayTokenValidationError) {
        throw new Error(`Invalid ORKESTRATOR_GATEWAY_TOKEN: ${error.message}`);
      }
      throw error;
    }
  }

  const existing = await readFile(authFile, "utf8")
    .then((contents) => JSON.parse(contents) as { token?: unknown })
    .catch(() => null);
  if (
    typeof existing?.token === "string" &&
    getGatewayTokenValidationError(existing.token) === null
  ) {
    return {
      token: normalizeGatewayToken(existing.token),
      authFile,
      editable: true,
      source: "file",
    };
  }

  const token = randomBytes(32).toString("base64url");
  await persistGatewayToken(authFile, token);
  return { token, authFile, editable: true, source: "file" };
}

export async function persistGatewayToken(authFile: string, token: string): Promise<void> {
  await mkdir(path.dirname(authFile), { recursive: true });
  const temporaryFile = `${authFile}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(temporaryFile, `${JSON.stringify({ token }, null, 2)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporaryFile, authFile);
  } finally {
    await rm(temporaryFile, { force: true }).catch(() => undefined);
  }
}

export async function readRequestBody(
  request: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ body: Buffer; bytes: number }> {
  const chunks: Buffer[] = [];
  let total = 0;
  let tooLarge = false;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) {
      tooLarge = true;
    } else {
      chunks.push(buffer);
    }
  }

  if (tooLarge) throw new RequestBodyTooLargeError("Request body is too large");
  return { body: Buffer.concat(chunks), bytes: total };
}

/**
 * Reads a body that may be gzip-coded (`coded-invoke-bodies`), bounding both
 * the coded bytes and the decoded ones by `maxBytes`. The decoded body may be
 * at most {@link MAX_CODED_INVOKE_BODY_RATIO} times the coded one. A coding
 * other than gzip is refused before anything is read into memory; a corrupt,
 * truncated or trailing-garbage body is a bad request.
 */
export async function readCodedRequestBody(
  request: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<{ body: Buffer; bytes: number; wireBytes: number; coded: boolean }> {
  const encoding = normalizeContentEncodingHeader(request.headers["content-encoding"]);
  if (encoding === "identity") {
    const { body, bytes } = await readRequestBody(request, maxBytes);
    return { body, bytes, wireBytes: bytes, coded: false };
  }
  if (encoding !== "gzip") {
    request.resume();
    throw new UnsupportedRequestEncodingError("Unsupported request content encoding");
  }
  const { body: coded, bytes: wireBytes } = await readRequestBody(request, maxBytes);
  if (wireBytes === 0) throw new InvalidRequestBodyError("Malformed coded request body");
  const limit = Math.min(maxBytes, wireBytes * MAX_CODED_INVOKE_BODY_RATIO);
  let body: Buffer;
  try {
    body = await gunzipAsync(coded, { maxOutputLength: limit });
  } catch (error) {
    if ((error as { code?: unknown }).code === "ERR_BUFFER_TOO_LARGE") {
      throw new RequestBodyTooLargeError("Request body is too large");
    }
    throw new InvalidRequestBodyError("Malformed coded request body");
  }
  return { body, bytes: body.byteLength, wireBytes, coded: true };
}

/** `identity` for no header or `identity`; otherwise the lower-cased coding (one only). */
function normalizeContentEncodingHeader(value: string | string[] | undefined): string {
  const raw = (Array.isArray(value) ? value.join(",") : (value ?? "")).trim().toLowerCase();
  if (raw === "" || raw === "identity") return "identity";
  return raw.includes(",") ? "unsupported" : raw;
}

export async function readJsonBody(
  request: IncomingMessage,
  maxBytes = MAX_JSON_BODY_BYTES,
  options: { coded?: boolean } = {},
): Promise<{ body: Record<string, unknown>; bytes: number; wireBytes: number; coded: boolean }> {
  const read = options.coded
    ? await readCodedRequestBody(request, maxBytes)
    : await readRequestBody(request, maxBytes).then((result) => ({
        ...result,
        wireBytes: result.bytes,
        coded: false,
      }));
  const { body, bytes, wireBytes, coded } = read;
  if (body.length === 0) return { body: {}, bytes, wireBytes, coded };
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new InvalidRequestBodyError("Malformed JSON request body");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new InvalidRequestBodyError("Expected JSON object body");
  }
  return { body: parsed as Record<string, unknown>, bytes, wireBytes, coded };
}

export async function readLoginToken(request: IncomingMessage): Promise<string> {
  const contentType = request.headers["content-type"] ?? "";
  const { body } = await readRequestBody(request);

  if (contentType.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.toString("utf8")) as unknown;
    } catch {
      return "";
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    return typeof (parsed as { token?: unknown }).token === "string"
      ? (parsed as { token: string }).token
      : "";
  }

  const params = new URLSearchParams(body.toString("utf8"));
  return params.get("token") ?? "";
}

function escapeHtml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/**
 * `hint` is only ever populated for an isolated development profile, where it
 * names the command that mints a single-use login link. It must never carry
 * credential material: the token stays in the mode-0600 auth file.
 */
export function loginPage(message = "", hint = ""): string {
  const escapedMessage = escapeHtml(message);
  const escapedHint = escapeHtml(hint);
  return `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Orkestrator Gateway</title>
    <style>
      :root { color-scheme: dark light; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
      body { min-height: 100vh; margin: 0; display: grid; place-items: center; background: #101214; color: #f4f4f5; }
      main { width: min(420px, calc(100vw - 32px)); }
      h1 { font-size: 20px; font-weight: 650; margin: 0 0 16px; }
      p { color: #a1a1aa; line-height: 1.5; margin: 0 0 20px; }
      label { display: block; font-size: 13px; color: #d4d4d8; margin-bottom: 8px; }
      input { box-sizing: border-box; width: 100%; height: 40px; border-radius: 6px; border: 1px solid #3f3f46; background: #18181b; color: #fafafa; padding: 0 12px; }
      button { height: 40px; margin-top: 12px; width: 100%; border: 0; border-radius: 6px; background: #fafafa; color: #18181b; font-weight: 650; cursor: pointer; }
      .error { color: #fca5a5; margin-bottom: 14px; }
      .hint { margin-top: 20px; padding: 12px; border: 1px solid #3f3f46; border-radius: 6px; background: #18181b; color: #a1a1aa; font-size: 13px; line-height: 1.5; overflow-wrap: anywhere; }
    </style>
  </head>
  <body>
    <main>
      <h1>Orkestrator Gateway</h1>
      <p>Enter the gateway token from the host machine to continue.</p>
      ${escapedMessage ? `<p class="error">${escapedMessage}</p>` : ""}
      <form method="post" action="${API_PREFIX}/login">
        <label for="token">Gateway token</label>
        <input id="token" name="token" type="password" autocomplete="current-password" autofocus />
        <button type="submit">Connect</button>
      </form>
      ${escapedHint ? `<p class="hint">${escapedHint}</p>` : ""}
    </main>
  </body>
</html>`;
}

export function loginPageResponse(
  response: ServerResponse,
  statusCode: number,
  html: string,
): void {
  // A login page under the legacy preview prefix keeps that route's sandbox.
  if (!response.hasHeader("content-security-policy")) {
    response.setHeader("content-security-policy", GATEWAY_LOGIN_CONTENT_SECURITY_POLICY);
  }
  support.textResponse(response, statusCode, html, "text/html; charset=utf-8");
}

export function wantsHtml(request: IncomingMessage): boolean {
  return request.headers.accept?.includes("text/html") ?? false;
}

export function filterGatewayCookie(
  cookieHeader: string | string[] | undefined,
): string | undefined {
  const rawCookie = Array.isArray(cookieHeader) ? cookieHeader.join("; ") : cookieHeader;
  if (!rawCookie) return undefined;

  const cookies = rawCookie
    .split(";")
    .map((cookie) => cookie.trim())
    .filter((cookie) => {
      const name = cookie.split("=", 1)[0] ?? "";
      return !GATEWAY_AUTH_COOKIE_NAMES.includes(name) && name.length > 0;
    });

  return cookies.length > 0 ? cookies.join("; ") : undefined;
}

export function sanitizeTargetRequestHeaders(
  headers: IncomingHttpHeaders,
  target: URL,
  stripOrigin = false,
): IncomingHttpHeaders {
  const sanitized: IncomingHttpHeaders = {
    ...headers,
    host: target.host,
  };
  const forwardedCookie = filterGatewayCookie(headers.cookie);
  if (forwardedCookie) {
    sanitized.cookie = forwardedCookie;
  } else {
    delete sanitized.cookie;
  }
  delete sanitized.authorization;
  delete sanitized.connection;
  delete sanitized["proxy-authorization"];
  const openCodePasswordHeader = sanitized["x-orkestrator-opencode-token"];
  delete sanitized["x-orkestrator-opencode-token"];
  const openCodePassword = Array.isArray(openCodePasswordHeader)
    ? openCodePasswordHeader[0]
    : openCodePasswordHeader;
  if (openCodePassword) {
    // The public gateway consumes its own Bearer Authorization header. Carry
    // OpenCode's per-process credential in a dedicated header across that hop,
    // then translate it into the Basic scheme the upstream server supports.
    sanitized.authorization = `Basic ${Buffer.from(`opencode:${openCodePassword}`).toString("base64")}`;
  }
  if (stripOrigin) {
    // This endpoint is an authenticated server-side hop to a loopback API.
    // Forwarding the public browser origin would make the loopback service
    // mistake the gateway for an untrusted direct browser caller.
    delete sanitized.origin;
  }
  return sanitized;
}

export function isLoopbackHostname(hostname: string): boolean {
  return (
    hostname === "127.0.0.1" ||
    hostname === "localhost" ||
    hostname === "::1" ||
    hostname === "[::1]"
  );
}

export function proxyPath(proxyPrefix: string, targetPath: string): string {
  const normalizedTargetPath = targetPath.startsWith("/") ? targetPath : `/${targetPath}`;
  return `${proxyPrefix}${normalizedTargetPath}`;
}

export function rewriteLocationHeader(location: string, target: URL, proxyPrefix?: string): string {
  if (!proxyPrefix) return location;

  try {
    const rewritten = new URL(location, target);
    if (rewritten.port === target.port && isLoopbackHostname(rewritten.hostname)) {
      return proxyPath(proxyPrefix, `${rewritten.pathname}${rewritten.search}${rewritten.hash}`);
    }
  } catch {
    return location;
  }

  return location;
}

export function rewriteCookiePath(proxyPrefix: string, targetPath: string | null): string {
  if (!targetPath || !targetPath.startsWith("/")) return `${proxyPrefix}/`;
  return proxyPath(proxyPrefix, targetPath);
}

export function rewriteSetCookieHeader(header: string, proxyPrefix?: string): string | null {
  if (!proxyPrefix) return header;

  const parts = header.split(";").map((part) => part.trim());
  const [nameValue = "", ...attributes] = parts;
  if (!nameValue) return null;
  const cookieName = nameValue.split("=", 1)[0] ?? "";
  if (GATEWAY_AUTH_COOKIE_NAMES.includes(cookieName)) return null;

  let path: string | null = null;
  const rewrittenAttributes: string[] = [];
  for (const attribute of attributes) {
    const [rawName, ...rawValue] = attribute.split("=");
    const name = (rawName ?? "").toLowerCase();
    if (name === "domain") continue;
    if (name === "path") {
      path = rawValue.join("=") || "/";
      continue;
    }
    rewrittenAttributes.push(attribute);
  }

  return [nameValue, `Path=${rewriteCookiePath(proxyPrefix, path)}`, ...rewrittenAttributes].join(
    "; ",
  );
}

export function rewriteSetCookieHeaders(
  headers: string | string[],
  proxyPrefix?: string,
): string | string[] | undefined {
  const values = Array.isArray(headers) ? headers : [headers];
  const rewritten = values
    .map((header) => rewriteSetCookieHeader(header, proxyPrefix))
    .filter((header): header is string => typeof header === "string" && header.length > 0);

  if (rewritten.length === 0) return undefined;
  return Array.isArray(headers) ? rewritten : rewritten[0];
}

export function sanitizeProxyResponseHeaders(
  headers: IncomingHttpHeaders,
  target: URL,
  proxyPrefix?: string,
): OutgoingHttpHeaders {
  const sanitized: OutgoingHttpHeaders = { ...headers };
  const rewrittenSetCookie = headers["set-cookie"]
    ? rewriteSetCookieHeaders(headers["set-cookie"], proxyPrefix)
    : undefined;
  if (rewrittenSetCookie) {
    sanitized["set-cookie"] = rewrittenSetCookie;
  } else {
    delete sanitized["set-cookie"];
  }
  if (headers.location) {
    sanitized.location = rewriteLocationHeader(headers.location, target, proxyPrefix);
  }
  delete sanitized.connection;
  delete sanitized["transfer-encoding"];
  // CORS is owned by the gateway. A proxied loopback service must not be able
  // to weaken or replace the origin policy selected for the public client.
  for (const header of Object.keys(sanitized)) {
    if (header.toLowerCase().startsWith("access-control-")) {
      delete sanitized[header];
    }
  }
  return sanitized;
}

export function responseStatusCanHaveBody(method: string | undefined, statusCode: number): boolean {
  return (
    method !== "HEAD" &&
    statusCode >= 200 &&
    statusCode !== 204 &&
    statusCode !== 205 &&
    statusCode !== 304
  );
}

export function canTransformProxyRepresentation(
  method: string | undefined,
  statusCode: number,
  contentRange: string | null,
): boolean {
  return (
    responseStatusCanHaveBody(method, statusCode) && statusCode !== 206 && contentRange === null
  );
}

export function parseStrictContentLengthHeader(value: string | null): number | null {
  if (!/^(?:0|[1-9]\d*)$/.test(value ?? "")) return null;
  const parsed = Number.parseInt(value!, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * Removes only the fields defined over the *content-coded* bytes. `Content-MD5`
 * (RFC 2616) and `Content-Digest` (RFC 9530) both cover the body after any
 * content-coding is applied, so an upstream value computed on the identity
 * loopback hop cannot describe a coded representation. `Repr-Digest` and the
 * legacy `Digest` cover the representation before coding and stay valid.
 */
export function stripCodedContentHeaders(headers: OutgoingHttpHeaders): void {
  delete headers["content-md5"];
  delete headers["content-digest"];
}

/**
 * Removes every field calculated over bytes the gateway has replaced. Used only
 * where a body is actually rewritten or recompressed: `ETag` and the
 * representation digests no longer match, and the gateway cannot serve ranges
 * over bytes it produced on the fly.
 */
export function stripTransformedRepresentationHeaders(headers: OutgoingHttpHeaders): void {
  stripCodedContentHeaders(headers);
  delete headers.etag;
  delete headers["repr-digest"];
  delete headers.digest;
  delete headers["accept-ranges"];
}

export interface EventClientWriter {
  /** Uncompressed bytes accepted from the application but not yet discharged. */
  readonly writableLength: number;
  /**
   * `byteLength` is the size of `chunk` when the caller already knows it. Event
   * frames always pass it, so a frame is measured once however many clients it
   * reaches; only short fixed strings such as keepalives leave it out.
   */
  write(chunk: string | Buffer, byteLength?: number): boolean;
  /**
   * Bytes a second the connection drained while it had a backlog, measured up
   * to now; `null` until it has fallen behind for long enough to tell.
   */
  drainRate?(): number | null;
  destroy(): void;
}

export type DrainAwareEventClientWriter = EventClientWriter & {
  onDrain(listener: () => void): void;
};

export type EventClientWriterMetrics = {
  sourceBytes(bytes: number): void;
  encodedBytes(bytes: number): void;
  compressionFailure?(): void;
  closed?(): void;
};

export class IdentityEventClientWriter implements DrainAwareEventClientWriter {
  private readonly drain = new DrainRateEstimator();
  private written = 0;

  constructor(
    readonly response: ServerResponse,
    private readonly metrics?: EventClientWriterMetrics,
  ) {}

  get writableLength(): number {
    return this.response.writableLength;
  }

  write(chunk: string | Buffer, byteLength?: number): boolean {
    const bytes = byteLength ?? Buffer.byteLength(chunk);
    this.metrics?.sourceBytes(bytes);
    this.metrics?.encodedBytes(bytes);
    this.drainRate();
    this.written += bytes;
    return this.response.write(chunk);
  }

  drainRate(): number | null {
    const queued = this.response.writableLength;
    return this.drain.sample(queued > 0, this.written - queued);
  }

  destroy(): void {
    this.response.destroy();
  }

  onDrain(listener: () => void): void {
    this.response.on("drain", listener);
  }
}

export class GzipEventClientWriter implements DrainAwareEventClientWriter {
  private readonly compressor = createStreamingGzip({ syncFinishFlush: true });
  private readonly drainListeners = new Set<() => void>();
  private readonly drain = new DrainRateEstimator();
  /** Compressed bytes handed to the response. */
  private written = 0;
  private pendingBytes = 0;
  private closed = false;

  constructor(
    readonly response: ServerResponse,
    private readonly metrics?: EventClientWriterMetrics,
  ) {
    this.compressor.pipe(response);
    this.compressor.on("data", (chunk: Buffer) => {
      this.written += chunk.byteLength;
      this.metrics?.encodedBytes(chunk.byteLength);
    });
    this.compressor.once("error", (error) => {
      this.metrics?.compressionFailure?.();
      if (!this.closed) response.destroy(error);
      this.destroy();
    });
    this.compressor.on("drain", () => this.notifyDrain());
    response.on("drain", () => this.notifyDrain());
  }

  get writableLength(): number {
    return this.pendingBytes + this.compressor.readableLength + this.response.writableLength;
  }

  write(chunk: string | Buffer, byteLength?: number): boolean {
    if (this.closed) return false;
    const bytes = byteLength ?? Buffer.byteLength(chunk);
    this.metrics?.sourceBytes(bytes);
    this.drainRate();
    this.pendingBytes += bytes;
    return this.compressor.write(chunk, (error) => {
      this.pendingBytes = Math.max(0, this.pendingBytes - bytes);
      if (error) {
        if (!this.closed) this.response.destroy(error);
        this.destroy();
      }
    });
  }

  drainRate(): number | null {
    // Bytes on the wire, so compressing a backlog does not count as draining it.
    return this.drain.sample(
      this.writableLength > 0,
      Math.max(0, this.written - this.response.writableLength),
    );
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.pendingBytes = 0;
    this.compressor.unpipe(this.response);
    this.compressor.destroy();
    if (!this.response.destroyed) this.response.destroy();
    this.drainListeners.clear();
    this.metrics?.closed?.();
  }

  onDrain(listener: () => void): void {
    this.drainListeners.add(listener);
  }

  private notifyDrain(): void {
    for (const listener of this.drainListeners) listener();
  }
}

export type GatewayEventClient = {
  /** Asked for keepalives an `EventSource` can see, instead of SSE comments. */
  keepaliveEvents?: boolean;
  /**
   * Event-name prefixes this client asked for, or `null` for "everything".
   *
   * Filtering is opt-in so an older client that does not send the parameter
   * keeps its current firehose behavior. It exists because terminal output is
   * namespaced per session: without it, every byte a local terminal produces is
   * also serialized to a remote browser that is looking at another environment.
   */
  prefixes: string[] | null;
  /**
   * Extra prefixes allowed even when excluded. With no base `prefixes`, this
   * also becomes the stream's restrictive allow-list.
   */
  includedPrefixes: string[] | null;
  /** Prefixes omitted unless explicitly restored by `includedPrefixes`. */
  excludedPrefixes: string[] | null;
  /** Exact output names for a terminal-only stream that opted into exact matching. */
  terminalEventNames?: ReadonlySet<string>;
  /**
   * A terminal-only stream's identity for `set_terminal_stream_events`, which
   * replaces its filter in place (G-2): the id announced in its first frame,
   * a digest of the credential that opened it, and the last applied revision.
   */
  terminalStream?: { id: string; owner: string; revision: number } | null;
  /**
   * Carries only per-node relayed events. Its cursor and replay window are the
   * relayed ring's, so nothing about it touches the main sequence.
   */
  relayedStream?: boolean;
  /** Sessions whose frames were dropped for this client since its last notice. */
  desyncedSessions: Set<string>;
  /**
   * Non-null from subscription until replay and its concurrent arrivals drain.
   * `emit()` appends here instead of writing live, preventing a later event from
   * overtaking the retained gap.
   */
  handshake?: GatewayReplayHandshake | null;
  /**
   * Whether this stream participates in the authoritative cursor sequence.
   * Terminal-only streams carry their own snapshot protocol and must never see
   * a replay control frame.
   */
  tracksReplayCursor?: boolean;
  /** Highest authoritative revision whose `id` this client has been sent. */
  sentRevision?: number;
  /**
   * This stream's push connection (`core/push/`), advertised in its
   * `gateway.connected` frame. Only an authoritative main stream has one.
   */
  pushStreamId?: string | null;
  /**
   * Newest revision this client's filter omitted since its last `id`. Flushed as
   * a `gateway.cursor` frame on the keepalive tick — without it a scoped stream's
   * cursor freezes under unrelated traffic and every reconnect reconciles.
   */
  omittedRevision?: number | null;
};

/**
 * Why a client must rehydrate from an authoritative snapshot instead of a gap.
 *
 * These are distinct on purpose: `cursor-expired` is a routine ring overrun,
 * while `cursor-ahead` and `invalid-cursor` mean the client sent something the
 * gateway never issued, and `replay-too-large` means the gap was retained but
 * could not be delivered without overrunning the client's buffer.
 */

export type BufferedGatewayEvent = {
  event: string;
  payload: unknown;
  message: Buffer;
  messageBytes: number;
  droppable: boolean;
  revision: number | null;
};

export type GatewayReplayHandshake = {
  events: BufferedGatewayEvent[];
  bytes: number;
};

/** Parses the opt-in `?events=` subscription filter. Empty/absent means all. */
export function parseEventSubscriptionFilter(value: string | null): string[] | null {
  if (value === null) return null;
  const prefixes = value
    .split(",")
    .map((prefix) => prefix.trim())
    .filter(Boolean);
  return prefixes.length > 0 ? prefixes : null;
}

export function eventMatchesSubscription(
  event: string,
  prefixes: string[] | null,
  includedPrefixes: string[] | null = null,
  excludedPrefixes: string[] | null = null,
): boolean {
  if (includedPrefixes?.some((prefix) => event.startsWith(prefix))) return true;
  if (excludedPrefixes?.some((prefix) => event.startsWith(prefix))) return false;
  // `includeEvents` makes an otherwise unscoped stream restrictive. This is
  // what lets one terminal connection opt one session back in after excluding
  // the terminal namespace without also receiving every authoritative event
  // already carried by the main stream.
  if (prefixes === null && includedPrefixes !== null) return false;
  if (prefixes === null) return true;
  return prefixes.some((prefix) => event.startsWith(prefix));
}

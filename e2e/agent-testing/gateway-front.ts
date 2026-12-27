/**
 * What stands between a phone and a profile's gateway in production, on
 * loopback, for a harness that measures a link (`slow-link-live.spec.ts`):
 *
 * - **The app's files as the real gateway sends them.** A `dev:test` profile with
 *   the production renderer passes them on from `vite preview`, marked `no-cache`
 *   and compressed on the way. The installed app's gateway reads them from disk:
 *   the build's own brotli or gzip files, hashed ones kept for good. With
 *   `filesFrom`, the front does the same, so a returning page downloads nothing.
 * - **HTTP/2 with TLS**, which a browser gets through Tailscale Serve, or plain
 *   HTTP/1.1, which it gets from the gateway itself.
 *
 * Everything else is passed on over HTTP/1.1 and answered as it arrives, event
 * streams included. It counts requests by class, because a relay in front of an
 * HTTP/2 connection sees only encrypted bytes. WebSockets are not passed on.
 *
 * The certificate is made for one run in a temporary directory and never
 * trusted by anything: the browser context has to ignore certificate errors.
 */
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { categorize, type LinkCategory } from "./remote-bandwidth-meter";

export interface GatewayFront {
  readonly url: string;
  /** Requests received so far, per class. */
  requests(): Record<LinkCategory, number>;
  /** Names of the hashed app files asked for so far, in order. */
  files(): readonly string[];
  close(): Promise<void>;
}

export interface GatewayFrontOptions {
  /** Speak HTTP/2 over TLS instead of plain HTTP/1.1. */
  http2?: boolean;
  /** The certificate to use with `http2`; a new one when left out. */
  certificate?: Certificate;
  /** The built renderer, to serve its hashed files as the real gateway does. */
  filesFrom?: string;
}

/** Headers of one connection, which HTTP/2 forbids or Node sets itself. */
const HOP_HEADERS = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "host"]);
/** `IMMUTABLE_ASSET_CACHE_CONTROL` in the gateway. */
const KEPT = "public, max-age=31536000, immutable";
const HASHED_FILE = /^\/assets\/([\w.-]+-[\w-]{8,}\.(js|css))$/;
const SUFFIXES = [
  ["br", ".br"],
  ["gzip", ".gz"],
] as const;

type Request = http.IncomingMessage | http2.Http2ServerRequest;
type Response = http.ServerResponse | http2.Http2ServerResponse;

export type Certificate = { key: string; cert: string };

/**
 * What Chromium's `--ignore-certificate-errors-spki-list` takes to accept this
 * certificate as a valid one. A context that ignores certificate errors is no
 * substitute: Chromium stores nothing that came with such an error, so a page
 * opened again would fetch every file again, which it does not behind a real
 * certificate.
 */
export function trustedKeyHash(certificate: Certificate): string {
  const key = new X509Certificate(certificate.cert).publicKey.export({
    type: "spki",
    format: "der",
  });
  return createHash("sha256").update(key).digest("base64");
}

export function loopbackCertificate(): Certificate {
  const directory = mkdtempSync(path.join(os.tmpdir(), "loopback-certificate-"));
  try {
    const [key, cert] = [path.join(directory, "key.pem"), path.join(directory, "cert.pem")];
    execFileSync(
      "openssl",
      // One argument string, split on spaces: none of the values holds one.
      `req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=localhost -addext subjectAltName=DNS:localhost,IP:127.0.0.1`
        .split(" ")
        .concat("-keyout", key, "-out", cert),
      { stdio: "ignore" },
    );
    return { key: readFileSync(key, "utf8"), cert: readFileSync(cert, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** Answers a hashed file from the build; false when the request is not for one. */
function answerFile(root: string, request: Request, response: http.ServerResponse): boolean {
  const match = HASHED_FILE.exec((request.url ?? "/").split("?", 1)[0]!);
  if (!match || request.method !== "GET") return false;
  const file = path.join(root, "assets", match[1]!);
  if (!existsSync(file)) return false;
  const offered = String(request.headers["accept-encoding"] ?? "")
    .split(",")
    .map((name) => name.trim().split(";")[0]);
  const coded = SUFFIXES.find(
    ([coding, suffix]) => offered.includes(coding) && existsSync(file + suffix),
  );
  const body = readFileSync(file + (coded?.[1] ?? ""));
  response.writeHead(200, {
    "content-type": match[2] === "js" ? "text/javascript" : "text/css",
    "content-length": body.byteLength,
    "cache-control": KEPT,
    vary: "Accept-Encoding",
    ...(coded ? { "content-encoding": coded[0] } : {}),
  });
  response.end(body);
  return true;
}

export async function startGatewayFront(
  gatewayUrl: string,
  options: GatewayFrontOptions = {},
): Promise<GatewayFront> {
  const gateway = new URL(gatewayUrl);
  const counts: Record<LinkCategory, number> = { events: 0, invoke: 0, websocket: 0, other: 0 };
  const files: string[] = [];
  const agent = new http.Agent({ keepAlive: true });
  const connections = new Set<{ destroy(): void }>();

  const handle = (request: Request, answerTo: Response) => {
    // Both kinds have the calls used here; their types only differ in overloads.
    const response = answerTo as http.ServerResponse;
    const target = request.url ?? "/";
    counts[categorize(target)] += 1;
    const file = HASHED_FILE.exec(target.split("?", 1)[0]!)?.[1];
    if (file) files.push(file);
    if (options.filesFrom && answerFile(options.filesFrom, request, response)) return;
    const publicHost = request.headers[":authority"] ?? request.headers.host;
    const headers: http.OutgoingHttpHeaders = { host: String(publicHost) };
    if (options.http2) {
      // As Serve says it: the public host, and that the browser used HTTPS.
      headers["x-forwarded-proto"] = "https";
      headers["x-forwarded-host"] = String(publicHost);
    }
    for (const [name, value] of Object.entries(request.headers)) {
      if (!name.startsWith(":") && !HOP_HEADERS.has(name)) headers[name] = value;
    }
    const upstream = http.request(
      {
        host: gateway.hostname,
        port: gateway.port,
        method: request.method,
        path: target,
        headers,
        agent,
      },
      (answer) => {
        const answered: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(answer.headers)) {
          if (!HOP_HEADERS.has(name)) answered[name] = value;
        }
        response.writeHead(answer.statusCode ?? 502, answered);
        response.flushHeaders?.();
        answer.pipe(response);
        answer.once("error", () => response.destroy());
      },
    );
    upstream.once("error", () => {
      if (response.headersSent) return void response.destroy();
      response.writeHead(502).end();
    });
    response.once("close", () => upstream.destroy());
    request.pipe(upstream);
  };

  const server = options.http2
    ? http2.createSecureServer(options.certificate ?? loopbackCertificate(), handle)
    : http.createServer(handle);
  server.on(options.http2 ? "session" : "connection", (connection: http2.ServerHttp2Session) => {
    connections.add(connection);
    connection.on("error", () => undefined);
    connection.once("close", () => connections.delete(connection));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `${options.http2 ? "https" : "http"}://127.0.0.1:${port}`,
    requests: () => ({ ...counts }),
    files: () => files.slice(),
    close: async () => {
      for (const connection of Array.from(connections)) connection.destroy();
      agent.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

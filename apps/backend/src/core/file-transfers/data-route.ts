import type { IncomingMessage, ServerResponse } from "node:http";

import { Compressor, type Coding } from "./coding.js";
import type { BundleEntry, TransferDestination, TransferSource } from "./ends.js";
import { asTransferError, fatal, TransferError, type TransferFailureKind } from "./errors.js";
import { FairGate } from "./fair-gate.js";
import { encodeFrameHeader, frame, MAX_FRAME_HEADER_BYTES, parseFrame } from "./frame.js";
import type { SourceFile } from "./files.js";
import type { EndRole } from "./journal.js";
import {
  BLOCK_BYTES,
  BUNDLE_BYTES,
  BUNDLE_FILES,
  MAX_BUNDLE_WIRE_BYTES,
  MAX_SERVED_REQUESTS,
} from "./limits.js";
import type { Passes, TransferKeys } from "./passes.js";
import type { SpeedLimit } from "./speed-limit.js";

/**
 * The binary route file data takes between machines, on the port the
 * backend already serves:
 *
 *   POST /__orkestrator/transfer/v1/<transfer>/<operation>
 *
 * It is outside the gateway's login on purpose. A pass opens one end of one
 * transfer here and nothing else, and the gateway token opens nothing here.
 */
export const TRANSFER_ROUTE_PREFIX = "/__orkestrator/transfer/v1/";
const ROUTE = /^\/__orkestrator\/transfer\/v1\/([0-9a-f-]{36})\/([a-z-]{1,20})$/;
export const TRANSFER_SIGNATURE_HEADER = "x-orkestrator-transfer-signature";

const MAX_REQUEST_BYTES = 4 + MAX_FRAME_HEADER_BYTES + MAX_BUNDLE_WIRE_BYTES;
/** A request whose bytes stop arriving for this long is dropped. */
const BODY_STALL_MS = 30_000;

/** What each operation of the route belongs to. */
const OPERATIONS: Readonly<Record<string, EndRole>> = {
  open: "source",
  block: "source",
  bundle: "source",
  digest: "source",
  pending: "destination",
  begin: "destination",
  window: "destination",
  write: "destination",
  "write-bundle": "destination",
  commit: "destination",
  gone: "destination",
};

const STATUS: Readonly<Record<TransferFailureKind, number>> = {
  transient: 503,
  fatal: 422,
  changed: 409,
  damaged: 400,
  pass: 401,
  identity: 401,
};

/** One end of a transfer that is open on this machine. */
export interface ServedEnd {
  keys: TransferKeys;
  source?: TransferSource;
  destination?: TransferDestination;
}

export interface DataRouteOptions {
  installationId(): string;
  end(transferId: string): ServedEnd | null;
  passes: Passes;
  speedLimit: SpeedLimit;
  /** Bytes this route sent or received, for tests and measurements. */
  onBytes?: (transferId: string, bytes: number) => void;
  /** Bytes of requests to a destination open here as they come in, whole or not. */
  onArrived?: (transferId: string, bytes: number) => void;
}

const never = new AbortController().signal;

const wholeNumber = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw fatal("invalid-request", "Invalid transfer request.");
  return value as number;
};
const text = (value: unknown, max = 200): string => {
  if (typeof value !== "string" || value.length > max)
    throw fatal("invalid-request", "Invalid transfer request.");
  return value;
};
const hash = (value: unknown): string => {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value))
    throw fatal("invalid-request", "Invalid transfer request.");
  return value;
};
export const codingOf = (value: unknown): Coding => (value === "zstd" ? "zstd" : "identity");
const rateOf = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;

export class DataRoute {
  private readonly gate = new FairGate(MAX_SERVED_REQUESTS);
  private readonly compressors = new WeakMap<TransferSource, Compressor>();

  constructor(private readonly options: DataRouteOptions) {}

  /** False when the address is not this route's. */
  async handle(request: IncomingMessage, response: ServerResponse, url: URL): Promise<boolean> {
    if (!url.pathname.startsWith(TRANSFER_ROUTE_PREFIX)) return false;
    response.setHeader("cache-control", "no-store");
    response.setHeader("x-content-type-options", "nosniff");
    const match = ROUTE.exec(url.pathname);
    // Browsers send an origin; no page has any business here.
    if (!match || url.search || request.method !== "POST" || request.headers.origin) {
      response.writeHead(404, { connection: "close" });
      response.end();
      return true;
    }
    const [, transferId, op] = match;
    try {
      const answer =
        op === "hello"
          ? await this.hello(request, transferId!)
          : await this.operate(request, transferId!, op!);
      await this.send(response, 200, answer.header, answer.data);
    } catch (error) {
      const known = asTransferError(error);
      const { kind, code, message } = known;
      // What is left of the request is not read; the connection ends with it.
      if (!request.complete) response.setHeader("connection", "close");
      await this.send(response, STATUS[kind], { error: { kind, code, message } });
    }
    return true;
  }

  private async send(
    response: ServerResponse,
    status: number,
    header: object,
    data?: Uint8Array,
  ): Promise<void> {
    if (response.destroyed) return;
    const body = frame(encodeFrameHeader(header), data);
    await new Promise<void>((resolve) => {
      response.once("close", resolve);
      response.writeHead(status, {
        "content-type": "application/octet-stream",
        "content-length": body.length,
      });
      response.end(body, () => resolve());
    });
  }

  /** Proves which machine this is, before the caller sends anything of value. */
  private async hello(request: IncomingMessage, transferId: string) {
    const { header } = parseFrame(await readBody(request, 4096));
    const nonce = text(header.nonce);
    const installationId = this.options.installationId();
    const end = this.options.end(transferId);
    return {
      header: {
        installationId,
        // Without the transfer there is nothing to prove; the caller learns
        // which machine claims to be here and that it needs a new pass.
        signature: end?.keys.sign("hello", [nonce, transferId, installationId]) ?? null,
      },
      data: undefined as Uint8Array | undefined,
    };
  }

  private async operate(request: IncomingMessage, transferId: string, op: string) {
    const role = Object.hasOwn(OPERATIONS, op) ? OPERATIONS[op]! : null;
    if (!role) throw fatal("unknown-operation", "Unknown transfer operation.");
    const authorization = request.headers.authorization ?? "";
    const pass = authorization.startsWith("Bearer ") ? authorization.slice(7) : null;
    // Refused before its body is read, unless a pass of this transfer may match.
    if (!pass || !this.options.end(transferId)) throw passRefused();
    return this.gate.run(transferId, async () => {
      const body = await readBody(
        request,
        op === "write" || op === "write-bundle" ? MAX_REQUEST_BYTES : 4 + MAX_FRAME_HEADER_BYTES,
        role === "destination" ? (bytes) => this.options.onArrived?.(transferId, bytes) : undefined,
      );
      const { json, header, data } = parseFrame(body);
      this.options.passes.check({
        transferId,
        role,
        pass,
        signature: request.headers[TRANSFER_SIGNATURE_HEADER],
        op,
        header: json,
      });
      const end = this.options.end(transferId);
      if (data.length > 0) await this.count(transferId, data.length);
      const answer =
        role === "source"
          ? await this.readFrom(end?.source, op, header)
          : await this.writeTo(end?.destination, op, header, data);
      if (answer.data) await this.count(transferId, answer.data.length);
      return answer;
    });
  }

  private async count(transferId: string, bytes: number): Promise<void> {
    this.options.onBytes?.(transferId, bytes);
    await this.options.speedLimit.take(bytes, never);
  }

  private async readFrom(
    source: TransferSource | undefined,
    op: string,
    header: Record<string, unknown>,
  ): Promise<{ header: object; data?: Uint8Array }> {
    if (!source) throw passRefused();
    let compressor = this.compressors.get(source);
    if (!compressor) this.compressors.set(source, (compressor = new Compressor()));
    if (op === "open") return { header: await source.open(wholeNumber(header.file), never) };
    if (op === "digest")
      return {
        header: await source.digest(wholeNumber(header.file), text(header.version), never),
      };
    if (op === "block") {
      const block = await source.block(
        wholeNumber(header.file),
        text(header.version),
        wholeNumber(header.block),
        0,
        never,
      );
      const { data, coding, size } = await compressor.encode(block.data, rateOf(header.rate));
      return { header: { hash: block.hash, coding, size }, data };
    }
    const files = Array.isArray(header.files) ? header.files.slice(0, BUNDLE_FILES) : [];
    const bundle = await source.bundle(files.map(wholeNumber), 0, never);
    const { data, coding, size } = await compressor.encode(bundle.data, rateOf(header.rate));
    return { header: { entries: bundle.entries, coding, size }, data };
  }

  private async writeTo(
    destination: TransferDestination | undefined,
    op: string,
    header: Record<string, unknown>,
    data: Buffer,
  ): Promise<{ header: object; data?: Uint8Array }> {
    if (!destination) throw passRefused();
    if (op === "pending") {
      const after = header.after === -1 ? -1 : wholeNumber(header.after);
      return { header: { files: await destination.pending(after, never) } };
    }
    if (op === "write-bundle") {
      const size = wholeNumber(header.size);
      if (size > BUNDLE_BYTES) throw fatal("invalid-request", "Invalid transfer request.");
      const entries = parseEntries(header.entries);
      await destination.bundle({ entries, data, coding: codingOf(header.coding), size }, 0, never);
      return { header: {} };
    }
    const file = wholeNumber(header.file);
    if (op === "gone") {
      await destination.gone(file, never);
      return { header: {} };
    }
    const version = text(header.version);
    if (op === "begin") {
      const info: SourceFile = {
        size: wholeNumber(header.size),
        version,
        executable: header.executable === true,
      };
      const begun = await destination.begin(file, info, never);
      return begun.state === "open"
        ? { header: { state: "open", at: begun.at }, data: begun.have }
        : { header: { state: begun.state } };
    }
    if (op === "window") {
      const { at, have } = await destination.window(file, version, wholeNumber(header.from), never);
      return { header: { at }, data: have };
    }
    if (op === "commit")
      return { header: await destination.commit(file, version, hash(header.sha256), never) };
    const size = wholeNumber(header.size);
    if (size > BLOCK_BYTES) throw fatal("invalid-request", "Invalid transfer request.");
    const block = { data, size, coding: codingOf(header.coding), hash: hash(header.hash) };
    await destination.write(file, version, wholeNumber(header.block), block, 0, never);
    return { header: {} };
  }
}

export function parseEntries(value: unknown): BundleEntry[] {
  if (!Array.isArray(value) || value.length > BUNDLE_FILES)
    throw fatal("invalid-request", "Invalid transfer request.");
  return value.map((entry: Record<string, unknown> | null) => ({
    file: wholeNumber(entry?.file),
    size: wholeNumber(entry?.size),
    sha256: hash(entry?.sha256),
    executable: entry?.executable === true,
  }));
}

function passRefused(): TransferError {
  return new TransferError("pass", "pass-refused", "The transfer's pass is not valid (any more).");
}

/** The whole body, whose length the caller announced, into one buffer. */
function readBody(
  request: IncomingMessage,
  max: number,
  onArrived?: (bytes: number) => void,
): Promise<Buffer> {
  const length = Number(request.headers["content-length"]);
  if (!Number.isSafeInteger(length) || length < 4 || length > max)
    return Promise.reject(fatal("invalid-request", "Invalid transfer request."));
  return new Promise((resolve, reject) => {
    const body = Buffer.allocUnsafe(length);
    let at = 0;
    const stalled = () =>
      finish(new TransferError("transient", "stalled", "The connection stopped sending."));
    let timer = setTimeout(stalled, BODY_STALL_MS);
    const finish = (error?: Error) => {
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(body);
    };
    request.on("data", (chunk: Buffer) => {
      clearTimeout(timer);
      timer = setTimeout(stalled, BODY_STALL_MS);
      if (at + chunk.length > length) return finish(fatal("invalid-request", "Too much data."));
      chunk.copy(body, at);
      at += chunk.length;
      onArrived?.(chunk.length);
    });
    request.on("end", () =>
      finish(at === length ? undefined : fatal("invalid-request", "Too little data.")),
    );
    request.on("error", finish);
    request.on("close", () => {
      if (!request.complete)
        finish(new TransferError("transient", "disconnected", "The connection was lost."));
    });
  });
}

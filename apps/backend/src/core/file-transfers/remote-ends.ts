import { randomBytes } from "node:crypto";

import { Compressor } from "./coding.js";
import {
  codingOf,
  parseEntries,
  TRANSFER_ROUTE_PREFIX,
  TRANSFER_SIGNATURE_HEADER,
} from "./data-route.js";
import type {
  Begun,
  Block,
  Bundle,
  Committed,
  DigestAnswer,
  OpenedSource,
  PendingFile,
  TransferDestination,
  TransferSource,
} from "./ends.js";
import { asTransferError, isTransferFailureKind, transient, TransferError } from "./errors.js";
import { encodeFrameHeader, frame, MAX_FRAME_HEADER_BYTES, parseFrame } from "./frame.js";
import type { SourceFile } from "./files.js";
import { MAX_BUNDLE_WIRE_BYTES } from "./limits.js";
import { publicKeyOf, signedBy, type IssuedPass, type TransferKeys } from "./passes.js";

/** Where a serving machine is and how it proves itself. */
export interface RouteTarget {
  /** `https:`, or a loopback address (the command node's own tunnels). */
  url: string;
  transferId: string;
  /** The installation the command node knows this machine by. */
  installationId: string;
  /** The serving end's public key for this transfer. */
  publicKey: string;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** No sign of life on a route with requests under way for this long: ask. */
const QUIET_MS = 10_000;
/** Without an answer to that within this long, its requests are given up. */
const PING_MS = 8_000;
const MAX_ANSWER_BYTES = 4 + MAX_FRAME_HEADER_BYTES + MAX_BUNDLE_WIRE_BYTES;

/** Only encrypted routes; a loopback address is this machine's end of an SSH tunnel. */
export function safeRouteUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TransferError("identity", "unsafe-route", "The machine's address is not valid.");
  }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    throw new TransferError("identity", "unsafe-route", "Only encrypted addresses are used.");
  return url.origin;
}

const CERTIFICATE = /CERT|SELF_SIGNED|UNABLE_TO_|ERR_TLS|HOSTNAME_MISMATCH|SSL/i;

/** A failed request as a {@link TransferError}; the address never enters the message. */
export function connectionError(error: unknown): TransferError {
  if (error instanceof TransferError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && CERTIFICATE.test(code))
    return new TransferError(
      "identity",
      "certificate",
      "The machine's certificate was not accepted.",
    );
  return transient("disconnected", "The other machine could not be reached.");
}

async function post(
  fetcher: Fetch,
  address: string,
  headers: Record<string, string>,
  body: Buffer,
  signal: AbortSignal,
  onActivity?: () => void,
): Promise<ReturnType<typeof parseFrame>> {
  let response: Response;
  let answer: Buffer;
  try {
    const init: RequestInit & { timeout: boolean; decompress: boolean } = {
      method: "POST",
      headers: { "content-type": "application/octet-stream", ...headers },
      body: body as Uint8Array<ArrayBuffer>,
      signal,
      redirect: "manual",
      timeout: false,
      decompress: false,
    };
    response = await fetcher(address, init);
    onActivity?.();
    const length = Number(response.headers.get("content-length"));
    if (response.type === "opaqueredirect" || !(length >= 4 && length <= MAX_ANSWER_BYTES)) {
      await response.body?.cancel().catch(() => undefined);
      throw transient("protocol", "The other machine's answer was not understood.");
    }
    answer = await readAnswer(response, length, onActivity);
  } catch (error) {
    if (signal.aborted && signal.reason instanceof TransferError) throw signal.reason;
    if (signal.aborted) throw transient("stopped", "The transfer was stopped.");
    throw connectionError(error);
  }
  const parsed = parseFrame(answer);
  if (response.status === 200) return parsed;
  const failure = parsed.header.error as Record<string, unknown> | undefined;
  if (!isTransferFailureKind(failure?.kind))
    throw transient("protocol", "The other machine's answer was not understood.");
  throw new TransferError(
    failure.kind,
    typeof failure.code === "string" ? failure.code.slice(0, 64) : "failed",
    typeof failure.message === "string" ? failure.message.slice(0, 500) : "The transfer failed.",
  );
}

async function readAnswer(
  response: Response,
  length: number,
  onActivity?: () => void,
): Promise<Buffer> {
  const answer = Buffer.allocUnsafe(length);
  let at = 0;
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    onActivity?.();
    if (at + chunk.length > length) break;
    answer.set(chunk, at);
    at += chunk.length;
  }
  if (at !== length) throw transient("disconnected", "The connection was lost.");
  return answer;
}

/**
 * Checks that the address leads to the machine the command node means,
 * without sending a pass or anything about the files.
 */
export async function proveIdentity(
  target: RouteTarget,
  signal: AbortSignal,
  fetcher: Fetch = fetch,
): Promise<void> {
  const nonce = randomBytes(24).toString("base64url");
  const { header } = await post(
    fetcher,
    `${safeRouteUrl(target.url)}${TRANSFER_ROUTE_PREFIX}${target.transferId}/hello`,
    {},
    frame(encodeFrameHeader({ nonce })),
    signal,
  );
  if (header.installationId !== target.installationId)
    throw new TransferError("identity", "wrong-machine", "The address leads to another machine.");
  if (header.signature === null)
    throw new TransferError("pass", "unknown-transfer", "The machine does not know the transfer.");
  const proven = signedBy(publicKeyOf(target.publicKey), header.signature, "hello", [
    nonce,
    target.transferId,
    target.installationId,
  ]);
  if (!proven)
    throw new TransferError("identity", "wrong-machine", "The machine did not prove itself.");
}

export interface RemoteOptions {
  target: RouteTarget;
  issued: Pick<IssuedPass, "pass" | "session">;
  /** This machine's keys for the transfer; the pass was issued to them. */
  keys: TransferKeys;
  fetcher?: Fetch;
}

/** Signed requests to one serving end, given up together when it goes silent. */
export class RemoteLink {
  private readonly address: string;
  private readonly requests = new Set<AbortController>();
  private heardAt = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: RemoteOptions) {
    const { target } = options;
    this.address = `${safeRouteUrl(target.url)}${TRANSFER_ROUTE_PREFIX}${target.transferId}/`;
  }

  async call(
    op: string,
    header: object,
    signal: AbortSignal,
    data?: Uint8Array,
  ): Promise<ReturnType<typeof parseFrame>> {
    const { issued, keys, target, fetcher = fetch } = this.options;
    const json = encodeFrameHeader(header);
    const stop = new AbortController();
    const abort = () => stop.abort(transient("stopped", "The transfer was stopped."));
    if (signal.aborted) abort();
    signal.addEventListener("abort", abort);
    if (this.requests.size === 0) this.heardAt = Date.now();
    this.requests.add(stop);
    this.watch();
    try {
      return await post(
        fetcher,
        `${this.address}${op}`,
        {
          authorization: `Bearer ${issued.pass}`,
          [TRANSFER_SIGNATURE_HEADER]: keys.sign("request", [
            issued.session,
            target.transferId,
            op,
            json,
          ]),
        },
        frame(json, data),
        stop.signal,
        () => {
          this.heardAt = Date.now();
        },
      );
    } finally {
      signal.removeEventListener("abort", abort);
      this.requests.delete(stop);
      if (this.requests.size === 0 && this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
    }
  }

  /** A connection can die without a word. A quiet route is asked for a sign of life. */
  private watch(): void {
    this.timer ??= setTimeout(
      () => {
        this.timer = null;
        if (this.requests.size === 0) return;
        if (Date.now() - this.heardAt < QUIET_MS) return this.watch();
        void proveIdentity(this.options.target, AbortSignal.timeout(PING_MS), this.options.fetcher)
          .then(() => {
            this.heardAt = Date.now();
          })
          .catch((error: unknown) => {
            const reason = asTransferError(error);
            for (const request of this.requests) request.abort(reason);
          })
          .finally(() => {
            if (this.requests.size > 0) this.watch();
          });
      },
      Math.max(1_000, QUIET_MS - (Date.now() - this.heardAt)),
    );
  }
}

function size(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0)
    throw transient("protocol", "The other machine's answer was not understood.");
  return value as number;
}

const ENTRIES = (value: unknown) => {
  try {
    return parseEntries(value);
  } catch {
    throw transient("protocol", "The other machine's answer was not understood.");
  }
};

/** The source end on another machine. */
export class RemoteSource implements TransferSource {
  constructor(private readonly link: RemoteLink) {}

  async open(file: number, signal: AbortSignal): Promise<OpenedSource> {
    const { header } = await this.link.call("open", { file }, signal);
    if (header.gone === true) return { gone: true };
    if (typeof header.version !== "string")
      throw transient("protocol", "The other machine's answer was not understood.");
    return {
      size: size(header.size),
      version: header.version,
      executable: header.executable === true,
    };
  }

  async block(
    file: number,
    version: string,
    block: number,
    rate: number,
    signal: AbortSignal,
  ): Promise<Block> {
    const { header, data } = await this.link.call("block", { file, version, block, rate }, signal);
    return {
      data,
      coding: codingOf(header.coding),
      size: size(header.size),
      hash: String(header.hash),
    };
  }

  async bundle(files: readonly number[], rate: number, signal: AbortSignal): Promise<Bundle> {
    const { header, data } = await this.link.call("bundle", { files, rate }, signal);
    return {
      entries: ENTRIES(header.entries),
      data,
      coding: codingOf(header.coding),
      size: size(header.size),
    };
  }

  async digest(file: number, version: string, signal: AbortSignal): Promise<DigestAnswer> {
    const { header } = await this.link.call("digest", { file, version }, signal);
    return {
      at: size(header.at),
      ...(typeof header.sha256 === "string" ? { sha256: header.sha256 } : {}),
    };
  }
}

/** The destination end on another machine. */
export class RemoteDestination implements TransferDestination {
  private readonly compressor = new Compressor();

  /** `compress` is off on a relay: its source decided already. */
  constructor(
    private readonly link: RemoteLink,
    private readonly compress: boolean,
    /** Its answer to the first question, if the command node has it already. */
    private known: PendingFile[] = [],
  ) {}

  private async encoded<T extends Block | Bundle>(value: T, rate: number): Promise<T> {
    if (!this.compress || value.coding !== "identity") return value;
    return { ...value, ...(await this.compressor.encode(value.data, rate)) };
  }

  async pending(after: number, signal: AbortSignal): Promise<PendingFile[]> {
    const { known } = this;
    this.known = [];
    if (after < 0 && known.length > 0) return known;
    const { header } = await this.link.call("pending", { after }, signal);
    const files = Array.isArray(header.files) ? header.files : [];
    return files.map((entry: Record<string, unknown>) => ({
      file: size(entry.file),
      size: size(entry.size),
    }));
  }

  async begin(file: number, info: SourceFile, signal: AbortSignal): Promise<Begun> {
    const { header, data } = await this.link.call("begin", { ...info, file }, signal);
    return header.state === "open" ? { state: "open", have: data } : { state: "settled" };
  }

  async write(
    file: number,
    version: string,
    block: number,
    data: Block,
    rate: number,
    signal: AbortSignal,
  ): Promise<void> {
    const coded = await this.encoded(data, rate);
    const { hash, coding, size: length } = coded;
    const header = { file, version, block, hash, coding, size: length };
    await this.link.call("write", header, signal, coded.data);
  }

  async bundle(bundle: Bundle, rate: number, signal: AbortSignal): Promise<void> {
    const { entries, coding, size: length, data } = await this.encoded(bundle, rate);
    await this.link.call("write-bundle", { entries, coding, size: length }, signal, data);
  }

  async commit(
    file: number,
    version: string,
    sha256: string,
    signal: AbortSignal,
  ): Promise<Committed> {
    const { header } = await this.link.call("commit", { file, version, sha256 }, signal);
    const { state } = header;
    if (state !== "settled" && state !== "incomplete" && state !== "hashing")
      throw transient("protocol", "The other machine's answer was not understood.");
    return { state };
  }

  async gone(file: number, signal: AbortSignal): Promise<void> {
    await this.link.call("gone", { file }, signal);
  }
}

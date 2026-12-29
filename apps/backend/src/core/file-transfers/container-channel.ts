import { spawn, type ChildProcess } from "node:child_process";

import { createLogger } from "@orkestrator/protocol/logger";

import { CONTAINER_TRANSFER_HELPER } from "./container-helper.js";
import { fatal, transient, type TransferError } from "./errors.js";
import { HELPER_SILENCE_MS, MAX_BUNDLE_WIRE_BYTES, UPLOAD_PREFIX } from "./limits.js";

const log = createLogger("file-transfers");

/**
 * The connection to the helper in a container: one process for the whole
 * transfer, started with the first question and again after the container
 * restarted. The helper's answers come from inside the container, so nothing
 * in them is trusted beyond their shape, and none is larger than a bound.
 */

const MAX_HEADER_BYTES = 4 * 1024 * 1024;
const WORKSPACE = "/workspace";

type Header = Record<string, unknown>;

export interface Answer {
  header: Header;
  body: Uint8Array;
}

interface Pending {
  /** What comes before the last answer. Its error ends this call alone. */
  part?: (header: Header) => void;
  resolve(answer: Answer): void;
  reject(error: unknown): void;
}

export interface ContainerWorkspace {
  /** The container now; throws a `TransferError` when it cannot be used. */
  container(): Promise<string>;
  /** Starts the helper; `docker exec` unless a test says otherwise. */
  start?(containerId: string, args: string[]): ChildProcess;
}

const dockerExec = (containerId: string, args: string[]): ChildProcess =>
  spawn("docker", ["exec", "-i", containerId, ...args], { stdio: ["pipe", "pipe", "pipe"] });

/** Why the helper did not start or ended, from what Docker says about it. */
function endedBecause(stderr: string, answered: boolean): TransferError {
  if (/no such container|is not running|is paused|is restarting/i.test(stderr))
    return transient("environment-stopped", "Start the environment to transfer its files.");
  if (!answered && /executable file not found|not found in \$PATH|no such file/i.test(stderr))
    return outdatedImage();
  return transient("not-open", "The environment's container stopped or restarted.");
}

export function outdatedImage(): TransferError {
  return fatal(
    "image-outdated",
    "This environment's image lacks what file transfers need. Update the Orkestrator base image and recreate the environment.",
  );
}

function headerOf(json: string): Header | null {
  try {
    const header: unknown = JSON.parse(json);
    return typeof header === "object" && header !== null && !Array.isArray(header)
      ? (header as Header)
      : null;
  } catch {
    return null;
  }
}

class Helper {
  private readonly pending = new Map<number, Pending>();
  private lastId = 0;
  private chunks: Buffer[] = [];
  private held = 0;
  private stderr = "";
  private answered = false;
  private heardAt = Date.now();
  private watch: ReturnType<typeof setInterval> | null = null;
  ended: TransferError | null = null;

  constructor(private readonly child: ChildProcess) {
    child.stdout!.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stderr!.on("data", (chunk: Buffer) => {
      if (this.stderr.length < 4_096) this.stderr += chunk.toString("utf8");
    });
    child.stdin!.on("error", () => undefined);
    child.once("error", () =>
      this.end(transient("docker-unavailable", "Docker does not answer on that machine.")),
    );
    child.once("close", () => this.end(endedBecause(this.stderr, this.answered)));
  }

  private end(why: TransferError): void {
    if (this.ended) return;
    this.ended = why;
    if (this.watch) clearInterval(this.watch);
    this.watch = null;
    this.chunks = [];
    const waiting = Array.from(this.pending.values());
    this.pending.clear();
    for (const { reject } of waiting) reject(why);
  }

  call(header: Header, body?: Uint8Array, part?: Pending["part"]): Promise<Answer> {
    if (this.ended) return Promise.reject(this.ended);
    this.lastId += 1;
    const id = this.lastId;
    return new Promise<Answer>((resolve, reject) => {
      this.pending.set(id, { resolve, reject, ...(part ? { part } : {}) });
      if (this.pending.size === 1) this.heardAt = Date.now();
      this.watch ??= setInterval(() => this.listen(), HELPER_SILENCE_MS / 5);
      this.watch.unref?.();
      const json = Buffer.from(JSON.stringify({ ...header, id }));
      const head = Buffer.allocUnsafe(8);
      head.writeUInt32BE(json.length, 0);
      head.writeUInt32BE(body?.length ?? 0, 4);
      this.child.stdin!.write(Buffer.concat([head, json]));
      if (body?.length) this.child.stdin!.write(body);
    });
  }

  /** The number of the call last made, to cancel it. */
  get last(): number {
    return this.lastId;
  }

  private listen(): void {
    if (this.pending.size === 0 || Date.now() - this.heardAt < HELPER_SILENCE_MS) return;
    this.stop(transient("not-open", "The environment's container does not answer."));
  }

  private receive(chunk: Buffer): void {
    if (this.ended) return;
    this.heardAt = Date.now();
    this.chunks.push(chunk);
    this.held += chunk.length;
    for (;;) {
      if (this.held < 8) return;
      if (this.chunks[0]!.length < 8) this.chunks = [Buffer.concat(this.chunks, this.held)];
      const headerBytes = this.chunks[0]!.readUInt32BE(0);
      const bodyBytes = this.chunks[0]!.readUInt32BE(4);
      if (headerBytes > MAX_HEADER_BYTES || bodyBytes > MAX_BUNDLE_WIRE_BYTES)
        return this.garbled();
      const needed = 8 + headerBytes + bodyBytes;
      if (this.held < needed) return;
      const data =
        this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks, this.held);
      const rest = data.subarray(needed);
      this.chunks = rest.length > 0 ? [rest] : [];
      this.held = rest.length;
      const header = headerOf(data.toString("utf8", 8, 8 + headerBytes));
      if (!header) return this.garbled();
      this.answered = true;
      this.answer(header, data.subarray(8 + headerBytes, needed));
    }
  }

  private answer(header: Header, body: Uint8Array): void {
    const id = Number(header.id);
    const waiting = this.pending.get(id);
    if (!waiting) return;
    if (header.done === true) {
      this.pending.delete(id);
      waiting.resolve({ header, body });
      return;
    }
    try {
      waiting.part?.(header);
    } catch (error) {
      // Nothing may be thrown at the process that delivers the output.
      this.pending.delete(id);
      waiting.reject(error);
      void this.call({ op: "cancel", list: id }).catch(() => undefined);
    }
  }

  private garbled(): void {
    log.warn("container.garbled-answer");
    this.stop(
      transient("not-open", "The environment's container gave an answer that makes no sense."),
    );
  }

  /** Ends the helper: it exits with its input; the client is ended if it lingers. */
  stop(why: TransferError): void {
    this.end(why);
    this.child.stdin!.end();
    const timer = setTimeout(() => this.child.kill("SIGKILL"), 2_000);
    timer.unref?.();
    this.child.once("close", () => clearTimeout(timer));
  }
}

export class ContainerChannel {
  private helper: Promise<Helper> | null = null;
  private current: Helper | null = null;
  /** Grows with every helper: a handle of an earlier one means nothing to the next. */
  generation = 0;
  /** The container of the helper started last. */
  private containerId = "";
  private closed = false;

  constructor(private readonly workspace: ContainerWorkspace) {}

  private connect(): Promise<Helper> {
    if (this.closed) return Promise.reject(transient("closed", "The transfer was closed."));
    if (this.current?.ended) {
      this.current = null;
      this.helper = null;
    }
    this.helper ??= this.start().catch((error: unknown) => {
      this.helper = null;
      throw error;
    });
    return this.helper;
  }

  private async start(): Promise<Helper> {
    const containerId = await this.workspace.container();
    const start = this.workspace.start ?? dockerExec;
    const helper = new Helper(
      start(containerId, ["node", "-e", CONTAINER_TRANSFER_HELPER, "--", WORKSPACE, UPLOAD_PREFIX]),
    );
    const { header } = await helper.call({ op: "hello" });
    if (header.ok !== true) {
      helper.stop(outdatedImage());
      throw outdatedImage();
    }
    if (this.closed) {
      helper.stop(transient("closed", "The transfer was closed."));
      throw transient("closed", "The transfer was closed.");
    }
    this.generation += 1;
    this.containerId = containerId;
    this.current = helper;
    return helper;
  }

  /** The container a question asked now is answered by. */
  async container(): Promise<string> {
    await this.connect();
    return this.containerId;
  }

  /** One question; `part` gets what the helper answers before the end. */
  async call(header: Header, body?: Uint8Array, part?: Pending["part"]): Promise<Answer> {
    return (await this.connect()).call(header, body, part);
  }

  /** The same, for something opened by the helper of `generation`. */
  async callOn(generation: number, header: Header, body?: Uint8Array): Promise<Answer> {
    const helper = await this.connect();
    if (this.generation !== generation)
      throw transient("not-open", "The environment's container was restarted.");
    return helper.call(header, body);
  }

  /** `call`, given up when `signal` aborts. */
  async cancellable(header: Header, signal: AbortSignal, part: Pending["part"]): Promise<Answer> {
    const helper = await this.connect();
    signal.throwIfAborted();
    const answer = helper.call(header, undefined, part);
    const list = helper.last;
    const cancel = () => void helper.call({ op: "cancel", list }).catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await answer;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  close(): void {
    this.closed = true;
    this.current?.stop(transient("closed", "The transfer was closed."));
    this.current = null;
  }
}

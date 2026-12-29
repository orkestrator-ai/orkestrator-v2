import { createLogger, formatLogError } from "@orkestrator/protocol/logger";

import { transient } from "./errors.js";

const log = createLogger("file-transfers");

/**
 * Hashing away from the backend's event loop.
 *
 * - {@link hashBlock}: one block's SHA-256. WebCrypto hashes on a pool thread.
 * - {@link followFile}: a whole file's SHA-256 while its bytes still arrive
 *   or are being sent. A worker thread reads the open file in order, up to
 *   where the caller says the file is ready, so the bytes come from the page
 *   cache and a large file is not read from the disk a second time.
 */

export async function hashBlock(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data as Uint8Array<ArrayBuffer>);
  return Buffer.from(digest).toString("hex");
}

/**
 * The worker's whole program, inline so that the bundled backend needs no
 * extra file. Files take turns, one chunk each. It gets descriptor numbers,
 * sizes and limits; it never opens a path and never sends file content.
 */
const WORKER_SOURCE = String.raw`
const { createHash } = require("node:crypto");
const { readSync } = require("node:fs");
const buffer = Buffer.allocUnsafe(2 * 1024 * 1024);
const files = new Map();
let running = false;
function step(id, file) {
  try {
    if (file.at < file.limit) {
      const want = Math.min(buffer.length, file.limit - file.at);
      const count = readSync(file.fd, buffer, 0, want, file.at);
      if (count === 0) throw new Error("short");
      file.hash.update(buffer.subarray(0, count));
      file.at += count;
    }
    if (file.at < file.size) return self.postMessage({ id, at: file.at });
    files.delete(id);
    self.postMessage({ id, sha256: file.hash.digest("hex") });
  } catch {
    files.delete(id);
    self.postMessage({ id, failed: true });
  }
}
async function run() {
  if (running) return;
  running = true;
  for (;;) {
    // Nothing is awaited between finding no work and leaving, so that a
    // message arriving meanwhile starts the next run.
    const ready = Array.from(files).filter(([, file]) => file.at < file.limit || file.size === 0);
    if (ready.length === 0) break;
    for (const [id, file] of ready) {
      if (files.get(id) === file) step(id, file);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }
  running = false;
}
self.onmessage = (event) => {
  const message = event.data;
  if (message.type === "open")
    files.set(message.id, { fd: message.fd, size: message.size, limit: 0, at: 0, hash: createHash("sha256") });
  const file = files.get(message.id);
  if (message.type === "close") {
    files.delete(message.id);
    self.postMessage({ id: message.id, closed: true });
  } else if (file && message.limit > file.limit) file.limit = Math.min(message.limit, file.size);
  void run();
};
`;

interface WorkerAnswer {
  id: number;
  at?: number;
  sha256?: string;
  failed?: true;
  closed?: true;
}

interface Follower {
  at: number;
  resolve(sha256: string): void;
  reject(error: Error): void;
  closed?: () => void;
}

let worker: Worker | null = null;
let workerUrl: string | null = null;
let nextId = 1;
const followers = new Map<number, Follower>();

/** The thread ends this long after its last file. */
const IDLE_THREAD_MS = 10_000;
let idle: ReturnType<typeof setTimeout> | undefined;

function start(): Worker {
  clearTimeout(idle);
  if (worker) return worker;
  workerUrl ??= URL.createObjectURL(new Blob([WORKER_SOURCE], { type: "application/javascript" }));
  const created = new Worker(workerUrl);
  (created as Worker & { unref?: () => void }).unref?.();
  created.onmessage = (event: MessageEvent<WorkerAnswer>) => {
    const answer = event.data;
    const follower = followers.get(answer.id);
    if (!follower) return;
    if (answer.at !== undefined) follower.at = answer.at;
    if (answer.sha256) follower.resolve(answer.sha256);
    if (answer.failed) follower.reject(transient("hash-failed", "The file could not be hashed."));
    if (answer.closed) {
      followers.delete(answer.id);
      follower.closed?.();
      if (followers.size === 0) {
        idle = setTimeout(() => stop(created), IDLE_THREAD_MS);
        idle.unref?.();
      }
    }
  };
  created.onerror = (event) => {
    event.preventDefault?.();
    log.warn("hash-worker.failed", { error: formatLogError(event, { message: false }) });
    stop(created);
  };
  worker = created;
  return created;
}

/** Ends the thread. It holds no lock and no open file of its own. */
function stop(ended: Worker): void {
  if (worker !== ended) return;
  clearTimeout(idle);
  worker = null;
  ended.terminate();
  for (const [id, follower] of Array.from(followers)) {
    followers.delete(id);
    follower.reject(transient("hash-failed", "The file could not be hashed."));
    follower.closed?.();
  }
}

/** Ends the thread now; a file still being hashed fails as interrupted. */
export function stopHashing(): void {
  if (worker) stop(worker);
}

export interface FileFollower {
  /** The file is ready to be hashed up to this offset. */
  advance(limit: number): void;
  /** Bytes hashed so far. */
  readonly at: number;
  readonly sha256: Promise<string>;
  /** Stops; afterwards the thread no longer reads the descriptor. */
  close(): Promise<void>;
}

/** Hashes the open file `fd` in order. The caller keeps `fd` open until `close` resolves. */
export function followFile(fd: number, size: number): FileFollower {
  const id = nextId++;
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  // Whoever awaits it still gets the rejection; nobody may be waiting yet.
  promise.catch(() => undefined);
  const follower: Follower = { at: 0, resolve, reject };
  followers.set(id, follower);
  const thread = start();
  thread.postMessage({ type: "open", id, fd, size });
  let closing: Promise<void> | null = null;
  return {
    advance(limit) {
      if (!closing && followers.has(id)) thread.postMessage({ type: "advance", id, limit });
    },
    get at() {
      return follower.at;
    },
    sha256: promise,
    close() {
      closing ??= new Promise<void>((done) => {
        if (!followers.has(id)) return done();
        follower.closed = done;
        reject(transient("hash-stopped", "Hashing was stopped."));
        thread.postMessage({ type: "close", id });
      });
      return closing;
    },
  };
}

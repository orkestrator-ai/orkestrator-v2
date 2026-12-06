import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { createProcessOwnerLock } from "@orkestrator/protocol/node/process-owner-lock";
import {
  isPublicNamespace,
  isPublicRequestId,
  type PublicActionName,
  type PublicReceipt,
} from "@orkestrator/protocol/public-api";
import { writePrivateFile } from "./config.js";

/**
 * Private client-side receipts. One is written *before* a mutation is sent,
 * so a lost response or a killed CLI never loses the request key needed to
 * query the backend. A local receipt records intent, not acceptance: it is
 * proof of nothing, is never resubmitted automatically, and never contains a
 * prompt, patch, or credential — only IDs and a digest of the intent.
 */

export const MAX_LOCAL_RECEIPTS_PER_INSTALLATION = 1_000;
/**
 * What pruning keeps once an installation is over the cap. Pruning to a lower
 * mark sorts a full directory once per hundred saves rather than on every save
 * past the cap (plan item 2003, finding D-13).
 */
export const LOCAL_RECEIPTS_PRUNED_TO = 900;
const RECEIPT_LOCK_TIMEOUT_MS = 10_000;
const MAX_RECEIPT_BYTES = 8 * 1024;

export interface LocalReceipt {
  version: 1;
  installationId: string;
  connection: string;
  /** Target leaf; omitted receipts belong to the connected installation. */
  node?: string;
  action: PublicActionName;
  requestId: string;
  namespace: string;
  /** SHA-256 of the canonical intent the client sent. */
  intentDigest: string;
  createdAt: string;
  updatedAt: string;
  operationId?: string;
  state?: PublicReceipt["state"];
  resources?: PublicReceipt["resources"];
}

function receiptKey(action: string, requestId: string, node?: string): string {
  const hash = createHash("sha256").update(action).update("\0").update(requestId);
  if (node) hash.update("\0node:").update(node);
  return hash.digest("hex");
}

function safeSegment(value: string): string {
  return /^[A-Za-z0-9._-]{1,200}$/.test(value)
    ? value
    : createHash("sha256").update(value).digest("hex");
}

export class LocalReceiptStore {
  constructor(private readonly root: string) {}

  private directory(installationId: string): string {
    return path.join(this.root, safeSegment(installationId));
  }

  private file(installationId: string, action: string, requestId: string, node?: string): string {
    return path.join(this.directory(installationId), `${receiptKey(action, requestId, node)}.json`);
  }

  async find(
    installationId: string,
    action: string,
    requestId: string,
    node?: string,
  ): Promise<LocalReceipt | null> {
    return this.readFile(this.file(installationId, action, requestId, node));
  }

  /** Records a new receipt, then prunes the installation's oldest if it is over the cap. */
  async save(receipt: LocalReceipt): Promise<void> {
    await this.write(receipt, (file) => this.prune(receipt.installationId, file));
  }

  /** Records the backend's answer even if a save pruned the original in the meantime. */
  async update(receipt: LocalReceipt, remote: PublicReceipt): Promise<void> {
    await this.write({
      ...receipt,
      namespace: remote.namespace,
      operationId: remote.operationId,
      state: remote.state,
      resources: remote.resources,
      updatedAt: new Date().toISOString(),
    });
  }

  /** Keeps atomic replacement and pruning under the same process-owned lock. */
  private async write(
    receipt: LocalReceipt,
    afterWrite?: (file: string) => Promise<void>,
  ): Promise<void> {
    const text = `${JSON.stringify(receipt)}\n`;
    if (Buffer.byteLength(text) > MAX_RECEIPT_BYTES) return;
    const file = this.file(receipt.installationId, receipt.action, receipt.requestId, receipt.node);
    // Keep lock metadata out of the installation's receipt directory.
    const lockDirectory = path.join(this.root, ".locks", safeSegment(receipt.installationId));
    const acquire = createProcessOwnerLock(lockDirectory, "receipts");
    const deadline = performance.now() + RECEIPT_LOCK_TIMEOUT_MS;
    let release = acquire();
    while (!release) {
      if (performance.now() >= deadline) throw new Error("Timed out locking local receipts");
      await setTimeout(20);
      release = acquire();
    }
    try {
      await writePrivateFile(file, text);
      await afterWrite?.(file);
    } finally {
      release();
    }
  }

  async list(installationId?: string, limit = 50): Promise<LocalReceipt[]> {
    const directories = installationId
      ? [this.directory(installationId)]
      : (await fs.readdir(this.root).catch(() => [])).map((name) => path.join(this.root, name));
    const receipts: LocalReceipt[] = [];
    for (const directory of directories) {
      const names = await fs.readdir(directory).catch(() => [] as string[]);
      for (const name of names) {
        if (!name.endsWith(".json")) continue;
        const receipt = await this.readFile(path.join(directory, name));
        if (receipt) receipts.push(receipt);
      }
    }
    receipts.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return receipts.slice(0, limit);
  }

  private async readFile(file: string): Promise<LocalReceipt | null> {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > MAX_RECEIPT_BYTES) return null;
      const value = JSON.parse(await fs.readFile(file, "utf8")) as Partial<LocalReceipt>;
      if (
        value.version !== 1 ||
        typeof value.installationId !== "string" ||
        (value.node !== undefined && typeof value.node !== "string") ||
        typeof value.action !== "string" ||
        !isPublicRequestId(value.requestId) ||
        !isPublicNamespace(value.namespace) ||
        typeof value.intentDigest !== "string" ||
        typeof value.createdAt !== "string" ||
        typeof value.updatedAt !== "string"
      ) {
        return null;
      }
      return value as LocalReceipt;
    } catch {
      return null;
    }
  }

  /**
   * Keep the newest receipts per installation; older ones are only a cache.
   * Over the cap, the oldest go until {@link LOCAL_RECEIPTS_PRUNED_TO} remain.
   * `kept`, the receipt just written, is never removed, even when another
   * file shares its modification time.
   */
  private async prune(installationId: string, kept: string): Promise<void> {
    const directory = this.directory(installationId);
    const names = (await fs.readdir(directory).catch(() => [] as string[])).filter((name) =>
      name.endsWith(".json"),
    );
    if (names.length <= MAX_LOCAL_RECEIPTS_PER_INSTALLATION) return;
    const entries = await Promise.all(
      names
        .map((name) => path.join(directory, name))
        .filter((file) => file !== kept)
        .map(async (file) => {
          const stat = await fs.stat(file).catch(() => null);
          return { file, mtime: stat?.mtimeMs ?? 0 };
        }),
    );
    entries.sort((a, b) => a.mtime - b.mtime);
    // `kept` counts towards the receipts that remain.
    const excess = entries.length + 1 - LOCAL_RECEIPTS_PRUNED_TO;
    for (const entry of entries.slice(0, Math.max(0, excess))) {
      await fs.rm(entry.file, { force: true }).catch(() => undefined);
    }
  }
}

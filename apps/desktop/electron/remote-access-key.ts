import {
  isBridgeAuthorityKeyPair,
  mintBridgeAuthorityKeyPair,
  type BridgeAuthorityKeyPair,
} from "@orkestrator/protocol/node/bridge-authority";
import { createLogger, formatLogError } from "@orkestrator/protocol/logger";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { SecureStorage } from "./connection-manager.js";

const log = createLogger("connections");

/** A locked keyring waits for its user; the backend does not wait with it. */
const STORAGE_TIMEOUT_MS = 10_000;

/**
 * The key this command node proves itself with to the machines that let its
 * agents open a shell (docs/architecture/remote-access.md, "Controller keys").
 *
 * An agent on this computer runs as the same user as the backend, so a key it
 * could read from disk would let it approve and open shells elsewhere. The key
 * is therefore saved only encrypted by the operating system's credential store
 * and handed to the backend over a pipe. Without that store (a development or
 * test profile, a Linux desktop with no keyring) it lives as long as this app
 * does, and the other machines ask for the new one after a restart.
 */
export class RemoteAccessControllerKey {
  private pair: Promise<BridgeAuthorityKeyPair> | undefined;

  constructor(
    private readonly options: {
      dataDir: string;
      /** Null keeps the key in memory only. */
      secureStorage: SecureStorage | null;
      platform?: NodeJS.Platform;
      timeoutMs?: number;
    },
  ) {}

  /** The same pair for as long as the app runs, whatever restarts under it. */
  load(): Promise<BridgeAuthorityKeyPair> {
    return (this.pair ??= this.resolve());
  }

  private async resolve(): Promise<BridgeAuthorityKeyPair> {
    const minted = mintBridgeAuthorityKeyPair();
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.options.timeoutMs ?? STORAGE_TIMEOUT_MS);
    });
    let abandoned = false;
    try {
      const saved = await Promise.race([this.saved(minted, () => abandoned), expired]);
      if (!saved) log.warn("remote-access.key-store-timeout");
      return saved ?? minted;
    } catch (error) {
      // Never overwritten: a store that is locked today still holds the key.
      log.warn("remote-access.key-not-saved", { error: formatLogError(error, { stack: false }) });
      return minted;
    } finally {
      abandoned = true;
      clearTimeout(timer);
    }
  }

  private async saved(
    minted: BridgeAuthorityKeyPair,
    abandoned: () => boolean,
  ): Promise<BridgeAuthorityKeyPair> {
    const store = this.options.secureStorage;
    if (!store || !(await store.isAsyncEncryptionAvailable())) return minted;
    // Chromium's fallback without a keyring encrypts with a key in its source.
    if (
      (this.options.platform ?? process.platform) === "linux" &&
      store.getSelectedStorageBackend?.() === "basic_text"
    )
      return minted;
    const file = path.join(this.options.dataDir, "remote-access-controller.key");
    const encrypted = await readFile(file).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (encrypted) {
      const pair: unknown = JSON.parse((await store.decryptStringAsync(encrypted)).result);
      if (isBridgeAuthorityKeyPair(pair)) return pair;
      throw new Error("The saved controller key is not usable.");
    }
    const content = await store.encryptStringAsync(JSON.stringify(minted));
    // The caller has gone on with a key of its own; saving this one would
    // announce a key no other machine was shown.
    if (abandoned()) return minted;
    await mkdir(this.options.dataDir, { recursive: true });
    const temporary = `${file}.${randomUUID()}`;
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: "wx", flush: true });
      await rename(temporary, file);
    } finally {
      await rm(temporary, { force: true });
    }
    return minted;
  }
}

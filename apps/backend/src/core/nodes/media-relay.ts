import { randomBytes } from "node:crypto";
import type { BackendId } from "@orkestrator/protocol/federation";
import {
  MEDIA_CAPABILITY_MAX_ENTRIES,
  MEDIA_CAPABILITY_MAX_LIFETIME_MS,
  MEDIA_CAPABILITY_PATTERN,
} from "../transcript-artifacts/index.js";

/**
 * Element requests cannot carry the command credential. Exchange an already
 * confined leaf capability for a command-origin alias over authenticated
 * invoke. Never let an anonymous GET select a node, port, path or redirect.
 */
export class MediaRelays {
  private readonly entries = new Map<
    string,
    { nodeId: BackendId; capability: string; until: number }
  >();

  mint(nodeId: BackendId, path: string, now = Date.now()): string {
    const capability = MEDIA_CAPABILITY_PATTERN.exec(path)?.[1];
    if (!capability) throw new Error("Invalid media path");
    for (const [key, entry] of Array.from(this.entries)) {
      if (entry.until <= now || (entry.nodeId === nodeId && entry.capability === capability))
        this.entries.delete(key);
    }
    if (this.entries.size >= MEDIA_CAPABILITY_MAX_ENTRIES)
      this.entries.delete(this.entries.keys().next().value!);
    const key = randomBytes(32).toString("base64url");
    this.entries.set(key, { nodeId, capability, until: now + MEDIA_CAPABILITY_MAX_LIFETIME_MS });
    return key;
  }

  resolve(key: string, now = Date.now()) {
    const entry = this.entries.get(key);
    if (!entry || entry.until <= now) return null;
    // The leaf enforces idle expiry and revocation on every read.
    return entry;
  }

  clear() {
    this.entries.clear();
  }
}

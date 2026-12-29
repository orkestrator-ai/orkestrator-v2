import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";

import { TransferError } from "./errors.js";
import type { EndRole } from "./journal.js";
import { PASS_TTL_MS } from "./limits.js";

/**
 * How two machines trust each other for one transfer
 * (docs/architecture/file-transfers.md, "Passes").
 *
 * Each end has a key pair of its own for each transfer. The command node,
 * which already knows both machines, hands each its peer's public key. The
 * machine that serves data proves itself first, by signing the caller's nonce;
 * only then does the caller send the pass. A pass alone is worth nothing: the
 * request must be signed with the key the pass was issued to.
 *
 * Private keys and passes stay in memory. The issuer keeps only the pass's
 * hash. A restart therefore ends every pass, and the command node asks for a
 * new one.
 */

const SCHEME = "orkestrator-transfer-v1";

export class TransferKeys {
  readonly publicKey: string;
  private readonly privateKey: KeyObject;

  constructor() {
    const pair = generateKeyPairSync("ed25519");
    this.privateKey = pair.privateKey;
    this.publicKey = pair.publicKey.export({ type: "spki", format: "der" }).toString("base64url");
  }

  sign(kind: string, parts: ReadonlyArray<string | Uint8Array>): string {
    return sign(null, message(kind, parts), this.privateKey).toString("base64url");
  }
}

function message(kind: string, parts: ReadonlyArray<string | Uint8Array>): Buffer {
  // Hashed one by one, so that no two different lists give the same message.
  const digests = [SCHEME, kind, ...parts].map((part) =>
    createHash("sha256").update(part).digest(),
  );
  return Buffer.concat(digests);
}

export function publicKeyOf(value: unknown): KeyObject {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{40,200}$/.test(value))
    throw new Error("Invalid transfer key.");
  const key = createPublicKey({
    key: Buffer.from(value, "base64url"),
    format: "der",
    type: "spki",
  });
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Invalid transfer key.");
  return key;
}

export function signedBy(
  key: KeyObject,
  signature: unknown,
  kind: string,
  parts: ReadonlyArray<string | Uint8Array>,
): boolean {
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/.test(signature)) return false;
  return verify(null, message(kind, parts), key, Buffer.from(signature, "base64url"));
}

/** What the active machine needs to reach the serving one; never logged or stored. */
export interface IssuedPass {
  pass: string;
  /** Names this issue of the pass; part of every signature. */
  session: string;
  /** The serving end's public key for this transfer. */
  publicKey: string;
}

interface Pass {
  hash: Buffer;
  session: string;
  peer: KeyObject;
  expiresAt: number;
}

function refused(): TransferError {
  return new TransferError("pass", "pass-refused", "The transfer's pass is not valid (any more).");
}

const endKey = (transferId: string, role: EndRole) => `${transferId}/${role}`;

/** The passes this machine issued, at most one for each end of a transfer. */
export class Passes {
  private readonly passes = new Map<string, Pass>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Replaces an earlier pass for the same end, which stops working. */
  issue(transferId: string, role: EndRole, peerKey: unknown): { pass: string; session: string } {
    const pass = randomBytes(32).toString("base64url");
    const session = randomBytes(16).toString("base64url");
    this.passes.set(endKey(transferId, role), {
      hash: createHash("sha256").update(pass).digest(),
      session,
      peer: publicKeyOf(peerKey),
      expiresAt: this.now() + PASS_TTL_MS,
    });
    return { pass, session };
  }

  /**
   * Checks one request: the pass for exactly this end, not expired, and the
   * request signed by the machine it was issued to. A valid use renews it.
   */
  check(input: {
    transferId: string;
    role: EndRole;
    pass: unknown;
    signature: unknown;
    op: string;
    header: Uint8Array;
  }): void {
    const entry = this.passes.get(endKey(input.transferId, input.role));
    if (!entry || typeof input.pass !== "string") throw refused();
    if (entry.expiresAt <= this.now()) {
      this.passes.delete(endKey(input.transferId, input.role));
      throw refused();
    }
    const hash = createHash("sha256").update(input.pass).digest();
    if (!timingSafeEqual(hash, entry.hash)) throw refused();
    const parts = [entry.session, input.transferId, input.op, input.header];
    if (!signedBy(entry.peer, input.signature, "request", parts)) throw refused();
    entry.expiresAt = this.now() + PASS_TTL_MS;
  }

  revoke(transferId: string, role?: EndRole): void {
    for (const each of role ? [role] : (["source", "destination"] as const))
      this.passes.delete(endKey(transferId, each));
  }

  clear(): void {
    this.passes.clear();
  }
}

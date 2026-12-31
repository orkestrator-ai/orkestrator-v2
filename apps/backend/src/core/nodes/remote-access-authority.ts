import { createHash } from "node:crypto";
import {
  bridgeAuthorityFromPublicKey,
  isBridgeAuthorityKey,
  type BridgeAuthority,
  type BridgeAuthorityRequest,
} from "@orkestrator/protocol/node/bridge-authority";
import type { ControllerAttachment } from "@orkestrator/protocol/command-nodes";
import type { DiagnosticsLink } from "./diagnostics-link.js";

export const SHELL_TARGET = "/__orkestrator/invoke?node-remote-access";

export interface ShellProof extends BridgeAuthorityRequest {
  publicKey?: string;
}

export type ShellBinding = { digest: string; fingerprint: string; verifier: BridgeAuthority };
type Binding = ShellBinding;

/** What the user compares by eye with the other machine's own settings. */
export function shellKeyFingerprint(publicKey: string) {
  return createHash("sha256").update(publicKey).digest("hex");
}

/**
 * The normal link proof derives from a gateway token. An attach with that
 * proof can offer a signer, never trust it. Trust comes from the target's
 * signed local policy change, which names each reviewed key, or a portable worker's single-use pairing code.
 * The attachment keeps only the fingerprint. Detach removes the binding.
 */
export class RemoteAccessAuthority {
  private readonly pinned = new Map<string, Binding>();
  private readonly candidates = new Map<string, Binding>();
  private pairedKey?: string;

  pair(key: unknown) {
    this.pairedKey = isBridgeAuthorityKey(key) ? key : undefined;
  }

  offer(link: DiagnosticsLink, proof?: ShellProof) {
    if (!proof || !isBridgeAuthorityKey(proof.publicKey)) return;
    const verifier = bridgeAuthorityFromPublicKey(proof.publicKey);
    if (!verifier.enforced || !verifier.check(proof).ok) return;
    return { digest: link.digest, fingerprint: shellKeyFingerprint(proof.publicKey), verifier };
  }

  pairedFingerprint(offer: Binding | undefined, proof?: ShellProof) {
    if (offer && this.pairedKey && this.pairedKey === proof?.publicKey) {
      this.pairedKey = undefined;
      return offer.fingerprint;
    }
    return undefined;
  }

  attach(controller: ControllerAttachment, offer: Binding) {
    if (controller.linkDigest !== offer.digest) return;
    const id = controller.controllerId;
    this.candidates.set(id, offer);
    if (controller.shellSignerDigest !== offer.fingerprint) return;
    const pin = this.pinned.get(id);
    if (pin?.fingerprint !== offer.fingerprint) this.pinned.set(id, offer);
    // The same key under a new link proof. Its verifier stays: a reconnect
    // must not reset the signature replay window.
    else if (pin.digest !== offer.digest) this.pinned.set(id, { ...offer, verifier: pin.verifier });
  }

  detach(id: string) {
    this.candidates.delete(id);
    this.pinned.delete(id);
  }

  /** The key a controller last offered. An offer alone grants nothing. */
  offered(id: string): string | undefined {
    return this.candidates.get(id)?.fingerprint;
  }

  /**
   * The offers matching what the user reviewed, or null when any has been
   * replaced or withdrawn since. Taken before waiting for the storage lease,
   * so a later attach cannot slip another key into the confirmation.
   */
  reviewed(controllers: readonly { id: string; fingerprint: string }[]) {
    const selected = new Map<string, Binding>();
    for (const { id, fingerprint } of controllers) {
      const offer = this.candidates.get(id);
      if (!offer || offer.fingerprint !== fingerprint) return null;
      selected.set(id, offer);
    }
    return selected;
  }

  admits(link: DiagnosticsLink, proof?: ShellProof) {
    const pin = this.pinned.get(link.controllerId);
    return !!proof && pin?.digest === link.digest && pin.verifier.check(proof).ok;
  }
}

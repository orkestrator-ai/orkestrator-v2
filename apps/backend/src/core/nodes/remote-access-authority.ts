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

type Binding = { digest: string; fingerprint: string; verifier: BridgeAuthority };

/**
 * The normal link proof derives from a gateway token. An attach with that
 * proof can offer a signer, never trust it. Trust comes from the target's
 * signed local policy change or a portable worker's single-use pairing code.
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
    const fingerprint = createHash("sha256").update(proof.publicKey).digest("hex");
    return { digest: link.digest, fingerprint, verifier };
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
    // A reconnect must not reset the signature replay window.
    if (
      controller.shellSignerDigest === offer.fingerprint &&
      this.pinned.get(id)?.fingerprint !== offer.fingerprint
    ) {
      this.pinned.set(id, offer);
    }
  }

  detach(id: string) {
    this.candidates.delete(id);
    this.pinned.delete(id);
  }

  /** Snapshot the exact attachments before waiting for the storage lease. */
  selection(disabled: readonly string[], enabled?: readonly string[]) {
    return new Map(
      Array.from(this.candidates).filter(
        ([id]) => !disabled.includes(id) && (!enabled || enabled.includes(id)),
      ),
    );
  }

  admits(link: DiagnosticsLink, proof?: ShellProof) {
    const pin = this.pinned.get(link.controllerId);
    return !!proof && pin?.digest === link.digest && pin.verifier.check(proof).ok;
  }
}

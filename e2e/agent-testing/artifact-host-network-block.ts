/**
 * WebRTC from a page in the movable desktop host (the side panel and full
 * screen), with the network block and without it. Every listener is on this
 * machine's loopback address.
 *
 * This host has a session of its own whose proxy leads nowhere
 * (`artifactHostProxyConfig`), so nothing is expected to get out without the
 * block either: here the two are independent layers. That the same script does
 * reach the same kind of listener from this Electron without the block is
 * shown in the main window by `packaged-network-block.ts`.
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Page } from "@playwright/test";
import { artifactFrameRuntimeScript } from "@orkestrator/protocol/artifact-frame-channel";
import type { ArtifactHostApi, ArtifactHostEvent } from "@orkestrator/protocol/artifact-host-ipc";
import type { LoopbackArtifactContentServer } from "../../apps/backend/src/core/transcript-artifacts/content-server";
import { sha256Hex } from "../../apps/backend/src/core/transcript-artifacts/dependency-manifest";
import {
  buildInteractiveCsp,
  DESKTOP_ARTIFACT_SHELL_ORIGIN,
  inlineScriptHash,
} from "../../apps/backend/src/core/transcript-artifacts/interactive-csp";
import {
  ESCAPE_FRAMES,
  EscapeListeners,
  escapeScript,
  type EscapeFrame,
  type EscapeHits,
} from "../../apps/backend/src/core/transcript-artifacts/webrtc-escape-test-support";

/** How long an attempt is given to reach a listener, and the host to notice a dead page. */
const NEGATIVE_WINDOW_MS = 5_000;
/** What the host sends when the page is no longer running. */
const ENDINGS: readonly ArtifactHostEvent["type"][] = [
  "navigation-blocked",
  "crashed",
  "unresponsive",
  "closed",
];
const NONCE = "nonce_host_network";

export interface HostNetworkBlockReport {
  /** The host's proxy alone. */
  withoutBlock: EscapeHits;
  /** The proxy and the block, as shipped. */
  withBlock: EscapeHits;
  /**
   * Per attacking frame, with the block: the event that ended the page, or
   * null while it kept running. The host ends a page that adds a frame.
   */
  ended: Record<EscapeFrame, ArtifactHostEvent["type"] | null>;
}

type HostWindow = {
  orkestrator: { artifactHost: ArtifactHostApi };
  __artifactHostEvents?: ArtifactHostEvent[];
};

/** Needs the page's `__artifactHostEvents` recorder, which the spec's journey installs. */
export async function measureHostNetworkBlock(
  window: Page,
  contentServer: LoopbackArtifactContentServer,
): Promise<HostNetworkBlockReport> {
  const listeners = new EscapeListeners();
  await listeners.start();
  const documents = new Map<string, { bytes: Uint8Array; csp: string }>();
  // The same bytes and Content Security Policy, without the network block.
  const plain = createServer((request, response) => {
    const document = documents.get(request.url ?? "/");
    if (!document) return void response.writeHead(404).end();
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": document.csp,
    });
    response.end(document.bytes);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      plain.once("error", reject);
      plain.listen(0, "127.0.0.1", resolve);
    });
    const eventsOf = (hostId: string) =>
      window.evaluate(
        (id) =>
          ((globalThis as unknown as HostWindow).__artifactHostEvents ?? [])
            .filter((event) => event.hostId === id)
            .map((event) => event.type),
        hostId,
      );
    const until = async (label: string, condition: () => Promise<boolean>) => {
      const deadline = Date.now() + 15_000;
      while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    /** Runs one page in the host for the whole window and returns the events it caused. */
    const run = async (frame: EscapeFrame, blocked: boolean) => {
      const identity = { artifactId: `art_host_network_${frame}`, revision: 1 };
      const runtime = artifactFrameRuntimeScript({ ...identity, nonce: NONCE });
      const attack = escapeScript(frame, listeners.ports);
      const bytes = new TextEncoder().encode(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p>${frame}</p><script>${runtime}</script><script>${attack}</script></body></html>`,
      );
      const csp = buildInteractiveCsp(
        [inlineScriptHash(runtime), inlineScriptHash(attack)],
        [DESKTOP_ARTIFACT_SHELL_ORIGIN],
      );
      const live = contentServer.mint({
        ...identity,
        preparedSha256: sha256Hex(bytes),
        contentSecurityPolicy: csp,
        load: async () => bytes,
        authorize: async () => true,
      });
      documents.set(`/${frame}`, { bytes, csp });
      const hostId = `network-${frame}-${blocked ? "blocked" : "open"}`;
      const result = await window.evaluate(
        (input) =>
          (globalThis as unknown as HostWindow).orkestrator.artifactHost.open({
            ...input,
            bounds: { x: 40, y: 80, width: 400, height: 240 },
            visible: true,
          }),
        {
          hostId,
          contentUrl: blocked
            ? live.url
            : `http://localhost:${(plain.address() as AddressInfo).port}/${frame}`,
          ...identity,
          generation: live.generation,
          readinessNonce: NONCE,
        },
      );
      if (!result.ok) throw new Error(result.error);
      await until(`the ${hostId} page`, async () =>
        (await eventsOf(hostId)).some((type) => type === "ready" || ENDINGS.includes(type)),
      );
      await new Promise((resolve) => setTimeout(resolve, NEGATIVE_WINDOW_MS));
      const events = await eventsOf(hostId);
      await window.evaluate(
        (id) => (globalThis as unknown as HostWindow).orkestrator.artifactHost.close(id),
        hostId,
      );
      return events;
    };

    for (const frame of ESCAPE_FRAMES) await run(frame, false);
    const withoutBlock = listeners.hits();
    listeners.reset();
    const ended = {} as HostNetworkBlockReport["ended"];
    for (const frame of ESCAPE_FRAMES) {
      const events = await run(frame, true);
      ended[frame] = events.find((type) => ENDINGS.includes(type)) ?? null;
    }
    return { withoutBlock, withBlock: listeners.hits(), ended };
  } finally {
    plain.closeAllConnections();
    await new Promise<void>((resolve) => plain.close(() => resolve()));
    listeners.close();
  }
}

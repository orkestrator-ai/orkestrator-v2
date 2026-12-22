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
import type { ElectronApplication } from "playwright";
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

/** What one page did in the host. */
export interface HostRun {
  /** The page loaded and its own runtime answered. */
  ready: boolean;
  /** The event that ended the page, with its reason, or null while it kept running. */
  ended: string | null;
  /** While the page runs: its document recorded that it had tried. False once it was ended. */
  attempted: boolean;
}

export interface HostNetworkBlockReport {
  /** The host's proxy alone. */
  withoutBlock: EscapeHits;
  /** The proxy and the block, as shipped. */
  withBlock: EscapeHits;
  /**
   * Per attacking frame, for each pass. The host ends a page that adds a
   * frame, before that frame loads, whether or not the block is there.
   */
  openRuns: Record<EscapeFrame, HostRun>;
  blockedRuns: Record<EscapeFrame, HostRun>;
}

type HostWindow = {
  orkestrator: { artifactHost: ArtifactHostApi };
  __artifactHostEvents?: ArtifactHostEvent[];
};

/** Needs the page's `__artifactHostEvents` recorder, which the spec's journey installs. */
export async function measureHostNetworkBlock(
  app: ElectronApplication,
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
          ((globalThis as unknown as HostWindow).__artifactHostEvents ?? []).filter(
            (event) => event.hostId === id,
          ),
        hostId,
      );
    /** Read in main, from the host's own frames: the renderer cannot see into them. */
    const attemptMade = () =>
      app.evaluate(async ({ webContents }, shellPrefix) => {
        const hosts = webContents
          .getAllWebContents()
          .filter(
            (contents) => !contents.isDestroyed() && contents.getURL().startsWith(shellPrefix),
          );
        const read = hosts.flatMap((contents) =>
          contents.mainFrame.framesInSubtree.map((frame) =>
            frame
              .executeJavaScript('document.documentElement.getAttribute("data-attempted")')
              .catch(() => null),
          ),
        );
        return (await Promise.all(read)).includes("true");
      }, `${DESKTOP_ARTIFACT_SHELL_ORIGIN}/`);
    const until = async (label: string, condition: () => Promise<boolean>) => {
      const deadline = Date.now() + 15_000;
      while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    /** Runs one page in the host for the whole window and says what it did. */
    const run = async (frame: EscapeFrame, blocked: boolean): Promise<HostRun> => {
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
        (await eventsOf(hostId)).some(({ type }) => type === "ready" || ENDINGS.includes(type)),
      );
      await new Promise((resolve) => setTimeout(resolve, NEGATIVE_WINDOW_MS));
      const events = await eventsOf(hostId);
      const ending = events.find(({ type }) => ENDINGS.includes(type));
      const attempted = ending ? false : await attemptMade();
      await window.evaluate(
        (id) => (globalThis as unknown as HostWindow).orkestrator.artifactHost.close(id),
        hostId,
      );
      return {
        ready: events.some(({ type }) => type === "ready"),
        ended: ending
          ? "reason" in ending
            ? `${ending.type}: ${ending.reason}`
            : ending.type
          : null,
        attempted,
      };
    };

    const openRuns = {} as HostNetworkBlockReport["openRuns"];
    for (const frame of ESCAPE_FRAMES) openRuns[frame] = await run(frame, false);
    const withoutBlock = listeners.hits();
    listeners.reset();
    const blockedRuns = {} as HostNetworkBlockReport["blockedRuns"];
    for (const frame of ESCAPE_FRAMES) blockedRuns[frame] = await run(frame, true);
    return { withoutBlock, withBlock: listeners.hits(), openRuns, blockedRuns };
  } finally {
    plain.closeAllConnections();
    await new Promise<void>((resolve) => plain.close(() => resolve()));
    listeners.close();
  }
}

import { LoopbackArtifactContentServer } from "../../apps/backend/src/core/transcript-artifacts/content-server";
import { sha256Hex } from "../../apps/backend/src/core/transcript-artifacts/dependency-manifest";
import {
  buildInteractiveCsp,
  DESKTOP_ARTIFACT_SHELL_ORIGIN,
  DESKTOP_RENDERER_ANCESTOR,
  inlineScriptHash,
} from "../../apps/backend/src/core/transcript-artifacts/interactive-csp";
import { artifactFrameRuntimeScript } from "@orkestrator/protocol/artifact-frame-channel";

const IDENTITY = { artifactId: "art_packaged_inline", revision: 1 };
const NONCE = "nonce_packaged_inline";

const AUTHORED_SCRIPT = `(() => {
  window.orkestratorArtifact.onTheme((theme) => {
    document.getElementById("theme").textContent = "Theme " + theme.appearance;
  });
  let count = 0;
  const button = document.getElementById("bump");
  button.addEventListener("click", () => { button.textContent = "Count " + ++count; });
})();`;

export interface PackagedInteractiveArtifact {
  /** What the page needs to frame the shell and check its messages. */
  probe: InteractiveProbeInput;
  /** The page itself, whose response carries its policies; the shell frames it. */
  documentUrl: string;
  close(): Promise<void>;
}

export interface InteractiveProbeInput {
  shellUrl: string;
  nonce: string;
  identity: { artifactId: string; revision: number; generation: string };
}

/**
 * An interactive document behind the backend's real content server and viewer
 * shell, framed the way a transcript row frames it. The permitted ancestors are
 * the backend's two desktop defaults (`runtime.ts`), so the packaged `file:`
 * renderer is admitted by the same source expression as in a release.
 */
export async function servePackagedInteractiveArtifact(
  /** The renderer's origin where it is not `file:`, as in a development build. */
  applicationOrigins: string[] = [],
): Promise<PackagedInteractiveArtifact> {
  const server = await LoopbackArtifactContentServer.start({
    frameAncestors: [
      DESKTOP_ARTIFACT_SHELL_ORIGIN,
      DESKTOP_RENDERER_ANCESTOR,
      ...applicationOrigins,
    ],
    applicationOrigins,
  });
  const runtime = artifactFrameRuntimeScript({ ...IDENTITY, nonce: NONCE });
  const bytes = new TextEncoder().encode(
    [
      '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>',
      '<p id="theme">Theme unset</p><button id="bump" type="button">Count 0</button>',
      `<script>${runtime}</script><script>${AUTHORED_SCRIPT}</script></body></html>`,
    ].join(""),
  );
  const live = server.mint({
    ...IDENTITY,
    preparedSha256: sha256Hex(bytes),
    contentSecurityPolicy: buildInteractiveCsp(
      [inlineScriptHash(runtime), inlineScriptHash(AUTHORED_SCRIPT)],
      [],
    ),
    load: async () => bytes,
    authorize: async () => true,
  });
  return {
    probe: {
      shellUrl: live.shellUrl,
      nonce: NONCE,
      identity: { ...IDENTITY, generation: live.generation },
    },
    documentUrl: live.url,
    close: () => server.close(),
  };
}

/**
 * Page code: frame the shell as `InlineInteractiveArtifact` does, answer the
 * document's `ready` with a theme and wait for the size that follows it. The
 * frame stays for the test to use.
 */
export async function probeInteractiveShell(
  input: InteractiveProbeInput,
): Promise<{ page: string; ready: boolean; sized: boolean }> {
  const contentOrigin = new URL(input.shellUrl).origin;
  const frame = document.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
  frame.referrerPolicy = "no-referrer";
  frame.dataset.securityProbe = "interactive";
  frame.style.cssText =
    "position:fixed;inset:16px;width:400px;height:150px;z-index:2147483647;background:white;color:black";
  return new Promise((resolve, reject) => {
    let ready = false;
    const timer = setTimeout(
      () => reject(new Error(ready ? "No size after the theme" : "The shell never became ready")),
      15000,
    );
    const receive = (event: MessageEvent) => {
      if (event.source !== frame.contentWindow || event.origin !== contentOrigin) return;
      const data = event.data as {
        channel?: string;
        type?: string;
        nonce?: string;
        height?: number;
        generation?: string;
      };
      if (data?.channel !== "orkestrator-artifact") return;
      if (data.type === "shell-disposed") {
        clearTimeout(timer);
        reject(new Error("The shell disposed the document"));
      } else if (data.type === "ready" && data.nonce === input.nonce) {
        ready = true;
        frame.contentWindow!.postMessage(
          {
            channel: "orkestrator-artifact",
            v: 1,
            type: "theme",
            ...input.identity,
            appearance: "dark",
            reducedMotion: false,
            viewport: { width: 400, height: 150 },
            tokens: {},
          },
          contentOrigin,
        );
      } else if (ready && data.type === "size" && data.generation === input.identity.generation) {
        clearTimeout(timer);
        window.removeEventListener("message", receive);
        resolve({
          page: location.protocol,
          ready,
          sized: (data.height ?? 0) > 0,
        });
      }
    };
    window.addEventListener("message", receive);
    frame.src = input.shellUrl;
    document.body.append(frame);
  });
}

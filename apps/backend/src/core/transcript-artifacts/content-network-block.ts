/**
 * The network block for executable artifact documents.
 *
 * The Content Security Policy stops fetch, WebSocket, images and the like, but
 * no CSP directive governs WebRTC: a page could still reach a STUN or TURN
 * server. `Connection-Allowlist: ()` allows the document no connection of any
 * kind, WebRTC included, and frames the document creates inherit it. It must
 * be on the document's own response; a parent's header does not reach it.
 *
 * Only some engines enforce it (Chromium 153 and later; not Firefox or WebKit
 * as of 2026-12). The viewer therefore asks the browser it runs in, by loading
 * the probe served at `/p` with the same list, and starts pages without a
 * click only on a positive answer. Nothing about the probe is secret: it has
 * no capability, no artifact data and names no artifact.
 */
import {
  ARTIFACT_FRAME_CHANNEL,
  ARTIFACT_NETWORK_BLOCK,
} from "@orkestrator/protocol/artifact-frame-channel";

import { inlineScriptHash } from "./interactive-csp.js";

/** Sent with every executable document. An empty list allows nothing. */
export const NETWORK_BLOCK_HEADERS = { "connection-allowlist": "()" } as const;

/**
 * The probe's copy of the header. It names a reporting endpoint because
 * Chromium before 159, the desktop app's 156 included, tells the page about a
 * connection it refused only when the header does. No endpoint of that name is
 * ever declared (`Reporting-Endpoints`), so no report leaves the browser.
 */
export const NETWORK_BLOCK_PROBE_HEADERS = {
  "connection-allowlist": `${NETWORK_BLOCK_HEADERS["connection-allowlist"]};report-to=probe`,
} as const;

/** How long the probe waits for the browser's own report before answering "not enforced". */
const REPORT_TIMEOUT_MS = 2_000;

interface ProbeConfig {
  channel: string;
  type: string;
  timeoutMs: number;
}

/**
 * The probe. Serialized with `toString()` and authorized by its hash, so it
 * must stay self-contained.
 *
 * It constructs one `RTCPeerConnection` with no servers, which contacts
 * nothing, and answers `enforced` only when the browser itself reports that it
 * enforced the allowlist on WebRTC. A refused request would prove less: it
 * looks the same when the server or the network failed.
 */
export function installNetworkBlockProbe(config: ProbeConfig): void {
  "use strict";
  if (window.parent === window) return;
  let answered = false;
  const answer = (enforced: boolean) => {
    if (answered) return;
    answered = true;
    // A yes or no about the browser: nothing here is worth addressing exactly.
    window.parent.postMessage({ channel: config.channel, v: 1, type: config.type, enforced }, "*");
  };
  setTimeout(() => answer(false), config.timeoutMs);
  try {
    new ReportingObserver(
      (reports) => {
        for (const report of reports) {
          const body = report.body as { connection?: unknown; disposition?: unknown } | null;
          if (body?.connection === "webrtc" && body.disposition === "enforce") answer(true);
        }
      },
      { types: ["connection-allowlist"], buffered: true },
    ).observe();
    new RTCPeerConnection().close();
  } catch {
    answer(false);
  }
}

const PROBE_SCRIPT = `(${installNetworkBlockProbe.toString()})(${JSON.stringify({
  channel: ARTIFACT_FRAME_CHANNEL,
  type: ARTIFACT_NETWORK_BLOCK,
  timeoutMs: REPORT_TIMEOUT_MS,
} satisfies ProbeConfig)});`;

const PROBE_BODY = Buffer.from(
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Network check</title></head><body><script>${PROBE_SCRIPT}</script></body></html>`,
  "utf8",
);

/** The probe document and its headers. Only the application's own pages may frame it. */
export function networkBlockProbeResponse(input: { frameAncestors: readonly string[] }): {
  body: Buffer;
  headers: Record<string, string>;
} {
  return {
    body: PROBE_BODY,
    headers: {
      ...NETWORK_BLOCK_PROBE_HEADERS,
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": [
        "default-src 'none'",
        `script-src ${inlineScriptHash(PROBE_SCRIPT)}`,
        "base-uri 'none'",
        "form-action 'none'",
        "sandbox allow-scripts",
        `frame-ancestors ${input.frameAncestors.length ? input.frameAncestors.join(" ") : "'none'"}`,
      ].join("; "),
      "content-length": String(PROBE_BODY.byteLength),
    },
  };
}

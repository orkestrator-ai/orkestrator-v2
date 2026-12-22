/**
 * The network block for interactive pages, in the shipping app's real `file:`
 * window: WebRTC from the page, a child frame and a nested frame, with the
 * block and without it. Every listener is on this machine's loopback address.
 *
 * Driven over a raw CDP session: Chromium 156 ends an artifact's process for a
 * frame's attempt, and Playwright then calls the whole page crashed, although
 * the application's own renderer is a different process and carries on.
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import type { CDPSession } from "playwright";
import {
  ARTIFACT_NETWORK_BLOCK,
  ARTIFACT_NETWORK_PROBE_PATH,
  ARTIFACT_SHELL_ALIVE,
  artifactProcessHostname,
} from "@orkestrator/protocol/artifact-frame-channel";
import { LoopbackArtifactContentServer } from "../../apps/backend/src/core/transcript-artifacts/content-server";
import { sha256Hex } from "../../apps/backend/src/core/transcript-artifacts/dependency-manifest";
import {
  buildInteractiveCsp,
  DESKTOP_ARTIFACT_SHELL_ORIGIN,
  DESKTOP_RENDERER_ANCESTOR,
  inlineScriptHash,
} from "../../apps/backend/src/core/transcript-artifacts/interactive-csp";
import {
  ESCAPE_ATTEMPTED,
  ESCAPE_FRAMES,
  ESCAPE_TRIED,
  EscapeListeners,
  escapeScript,
  type EscapeFrame,
  type EscapeHits,
} from "../../apps/backend/src/core/transcript-artifacts/webrtc-escape-test-support";

const SIBLING = "sibling";
/** How long a blocked attempt is given to reach a listener; the control needs well under a second. */
const NEGATIVE_WINDOW_MS = 5_000;

export interface PackagedNetworkBlockReport {
  /** The desktop's own check of the block, as the renderer asks it. */
  probe: unknown;
  withoutBlock: EscapeHits;
  withBlock: EscapeHits;
  /**
   * Per attacking frame, with the block: what became of the attacking page.
   * Either way its attempt is confirmed: the page said it had tried, or its
   * process ended after it said it was about to.
   */
  attacker: Record<EscapeFrame, "kept running" | "stopped">;
  /** Per attacking frame, with the block: what became of another page that was running. */
  sibling: Record<EscapeFrame, "kept running" | "stopped">;
  /** Per attacking frame: that same page, opened again, runs its script again. */
  runsAgain: Record<EscapeFrame, boolean>;
}

type Seen = {
  source: string;
  type?: string;
  attempted?: string;
  tried?: string;
  enforced?: unknown;
};

/** Runs `code` in the application's own document. */
async function evaluate<Result, Input>(
  session: CDPSession,
  code: (input: Input) => Result | Promise<Result>,
  input: Input,
): Promise<Result> {
  const reply = await session.send("Runtime.evaluate", {
    expression: `(${code.toString()})(${JSON.stringify(input) ?? ""})`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (reply.exceptionDetails) {
    const { exception, text } = reply.exceptionDetails;
    throw new Error(exception?.description ?? text);
  }
  return reply.result.value as Result;
}

/** Page code: record, per named frame, the messages that arrive from it or from inside it. */
function installRecorder({
  attemptedKey,
  triedKey,
}: {
  attemptedKey: string;
  triedKey: string;
}): void {
  const state = window as unknown as { __networkBlockSeen: Seen[] };
  state.__networkBlockSeen = [];
  window.addEventListener("message", (event) => {
    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== "object") return;
    const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>("[data-network-block]"));
    const source = frames.find((frame) => frame.contentWindow === event.source);
    state.__networkBlockSeen.push({
      source: source?.dataset.networkBlock ?? "inside",
      type: data.type as string | undefined,
      attempted: data[attemptedKey] as string | undefined,
      tried: data[triedKey] as string | undefined,
      enforced: data.enforced,
    });
  });
}

function openFrame(session: CDPSession, name: string, src: string, sandbox: string): Promise<void> {
  return evaluate(
    session,
    ({ name, src, sandbox }: { name: string; src: string; sandbox: string }) => {
      const frame = document.createElement("iframe");
      frame.setAttribute("sandbox", sandbox);
      frame.referrerPolicy = "no-referrer";
      frame.dataset.networkBlock = name;
      frame.style.cssText = "position:fixed;inset:16px;width:300px;height:150px";
      frame.src = src;
      document.body.append(frame);
    },
    { name, src, sandbox },
  );
}

const closeFrames = (session: CDPSession) =>
  evaluate(
    session,
    () => {
      for (const frame of Array.from(document.querySelectorAll("[data-network-block]")))
        frame.remove();
      (window as unknown as { __networkBlockSeen: Seen[] }).__networkBlockSeen = [];
    },
    undefined,
  );

const seen = (session: CDPSession) =>
  evaluate(
    session,
    // Absent once the application's document is not the one the recorder was installed in.
    () => (window as unknown as { __networkBlockSeen?: Seen[] }).__networkBlockSeen ?? null,
    undefined,
  ).then((messages) => {
    if (!messages) throw new Error("The application's own window was reloaded");
    return messages;
  });

async function until(label: string, condition: () => Promise<boolean>, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const SHELL_SANDBOX = "allow-scripts allow-same-origin";
const DOCUMENT_SANDBOX = "allow-scripts";

export async function measurePackagedNetworkBlock(
  session: CDPSession,
): Promise<PackagedNetworkBlockReport> {
  const listeners = new EscapeListeners();
  const documents = new Map<string, { bytes: Uint8Array; csp: string }>();
  let content: LoopbackArtifactContentServer | undefined;
  let control: Server | undefined;
  try {
    await listeners.start();
    const server = await LoopbackArtifactContentServer.start({
      frameAncestors: [DESKTOP_ARTIFACT_SHELL_ORIGIN, DESKTOP_RENDERER_ANCESTOR],
      applicationOrigins: [],
    });
    content = server;
    const define = (name: string, script: string) =>
      documents.set(name, {
        bytes: new TextEncoder().encode(
          `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><p>${name}</p><script>${script}</script></body></html>`,
        ),
        csp: buildInteractiveCsp([inlineScriptHash(script)], [DESKTOP_RENDERER_ANCESTOR]),
      });
    define(SIBLING, "document.body.dataset.ran = 'true';");
    for (const frame of ESCAPE_FRAMES) define(frame, escapeScript(frame, listeners.ports));
    const shellUrl = (name: string) => {
      const { bytes, csp } = documents.get(name)!;
      const live = server.mint({
        artifactId: `art_network_${name}`,
        revision: 1,
        preparedSha256: sha256Hex(bytes),
        contentSecurityPolicy: csp,
        load: async () => bytes,
        authorize: async () => true,
      });
      // On its own loopback name, as the renderer opens it.
      const url = new URL(live.shellUrl);
      url.hostname = artifactProcessHostname(live.generation);
      return url.href;
    };
    // The same bytes and Content Security Policy, without the network block.
    const plain = createServer((request, response) => {
      const document = documents.get((request.url ?? "/").slice(1));
      if (!document) return void response.writeHead(404).end();
      response.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": document.csp,
      });
      response.end(document.bytes);
    });
    control = plain;
    await new Promise<void>((resolve, reject) => {
      plain.once("error", reject);
      plain.listen(0, "127.0.0.1", resolve);
    });
    const controlOrigin = `http://localhost:${(plain.address() as AddressInfo).port}`;

    await evaluate(session, installRecorder, {
      attemptedKey: ESCAPE_ATTEMPTED,
      triedKey: ESCAPE_TRIED,
    });
    const attempted = (frame: EscapeFrame) => async () =>
      (await seen(session)).some((message) => message.attempted === frame);
    const tried = async (frame: EscapeFrame) =>
      (await seen(session)).some((message) => message.tried === frame);
    const alive = async (name: string) =>
      (await seen(session)).filter(
        (message) => message.source === name && message.type === ARTIFACT_SHELL_ALIVE,
      ).length;

    for (const frame of ESCAPE_FRAMES)
      await openFrame(session, `control-${frame}`, `${controlOrigin}/${frame}`, DOCUMENT_SANDBOX);
    for (const frame of ESCAPE_FRAMES)
      await until(`the unblocked ${frame} attempt`, attempted(frame));
    await until("every unblocked TURN connection", async () => {
      const hits = listeners.hits();
      return ESCAPE_FRAMES.every((frame) => hits[frame].turnTcp > 0 && hits[frame].turnTls > 0);
    }).catch(() => undefined); // The caller asserts on the counts and names what is missing.
    const withoutBlock = listeners.hits();
    await closeFrames(session);

    await openFrame(
      session,
      "probe",
      `${server.status().origin}${ARTIFACT_NETWORK_PROBE_PATH}`,
      DOCUMENT_SANDBOX,
    );
    const verdicts = async () =>
      (await seen(session)).filter((message) => message.type === ARTIFACT_NETWORK_BLOCK);
    await until("the network-block probe", async () => (await verdicts()).length > 0);
    const probe = (await verdicts())[0]!.enforced;
    await closeFrames(session);

    listeners.reset();
    const attacker = {} as PackagedNetworkBlockReport["attacker"];
    const sibling = {} as PackagedNetworkBlockReport["sibling"];
    const runsAgain = {} as PackagedNetworkBlockReport["runsAgain"];
    for (const frame of ESCAPE_FRAMES) {
      await openFrame(session, SIBLING, shellUrl(SIBLING), SHELL_SANDBOX);
      await until("the sibling page", async () => (await alive(SIBLING)) > 0);
      await openFrame(session, `blocked-${frame}`, shellUrl(frame), SHELL_SANDBOX);
      await until(`the blocked ${frame} attempt`, attempted(frame));
      // Any answer already in flight lands before the count starts.
      await new Promise((resolve) => setTimeout(resolve, 500));
      const before = await alive(SIBLING);
      const attackerBefore = await alive(`blocked-${frame}`);
      await new Promise((resolve) => setTimeout(resolve, NEGATIVE_WINDOW_MS));
      sibling[frame] = (await alive(SIBLING)) > before ? "kept running" : "stopped";
      attacker[frame] =
        (await alive(`blocked-${frame}`)) > attackerBefore ? "kept running" : "stopped";
      // Saying it is about to is not trying: a page still alive has to say it did.
      if (attacker[frame] === "kept running" && !(await tried(frame)))
        throw new Error(`The blocked ${frame} page never made its attempt`);
      await closeFrames(session);
      // The attacking page itself, as Retry opens it. Its script runs again
      // only if a process that ended the first time does not end it here.
      await openFrame(session, `blocked-${frame}`, shellUrl(frame), SHELL_SANDBOX);
      runsAgain[frame] = await until(`the ${frame} page run again`, attempted(frame))
        .then(() => true)
        .catch(() => false);
      await closeFrames(session);
    }
    return { probe, withoutBlock, withBlock: listeners.hits(), attacker, sibling, runsAgain };
  } finally {
    await closeFrames(session).catch(() => undefined);
    await content?.close();
    if (control) {
      control.closeAllConnections();
      await new Promise<void>((resolve) => control!.close(() => resolve()));
    }
    listeners.close();
  }
}

/**
 * What the application's own window must keep: an image from another host in a
 * reply, and the WebSocket and HTTP connections of a remote terminal. The
 * block belongs to the artifact page's response, so none of these changes.
 */
export async function measureApplicationNetwork(
  session: CDPSession,
): Promise<{ image: boolean; request: boolean; webSocket: boolean }> {
  const pixel = Buffer.from("R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==", "base64");
  const server = createServer((request, response) => {
    response.setHeader("access-control-allow-origin", "*");
    if (request.url === "/image.gif") {
      response.setHeader("content-type", "image/gif");
      response.end(pixel);
    } else response.end("ok");
  });
  // `closeAllConnections` leaves upgraded sockets open, and `close` waits for them.
  const upgraded = new Set<Duplex>();
  server.on("upgrade", (request, socket) => {
    upgraded.add(socket);
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.on("error", () => undefined);
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    // One unmasked text frame: "ok".
    socket.write(Buffer.from([0x81, 0x02, 0x6f, 0x6b]));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  try {
    return await evaluate(
      session,
      async (host: string) => {
        const image = new Promise<boolean>((resolve) => {
          const element = new Image();
          element.onload = () => resolve(element.naturalWidth === 1);
          element.onerror = () => resolve(false);
          element.src = `http://${host}/image.gif`;
        });
        const webSocket = new Promise<boolean>((resolve) => {
          const socket = new WebSocket(`ws://${host}/terminal`);
          socket.onmessage = (event) => {
            resolve(event.data === "ok");
            socket.close();
          };
          socket.onerror = () => resolve(false);
        });
        const request = fetch(`http://${host}/request`)
          .then((response) => response.text())
          .then((text) => text === "ok")
          .catch(() => false);
        return { image: await image, request: await request, webSocket: await webSocket };
      },
      `127.0.0.1:${(server.address() as AddressInfo).port}`,
    );
  } finally {
    for (const socket of upgraded) socket.destroy();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

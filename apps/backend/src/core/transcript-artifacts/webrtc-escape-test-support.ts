/**
 * Loopback listeners and the attacking page for the "can an interactive page
 * reach the network outside fetch?" checks: WebRTC over STUN (UDP), TURN over
 * TCP and TURN over TLS, from the document itself, a child frame it creates and a
 * frame nested inside that child.
 *
 * Every (frame, way out) pair has its own listener, so a hit names what got
 * out and from where. Everything binds 127.0.0.1; no outside host is named.
 */
import { createSocket, type Socket } from "node:dgram";
import { createServer, type AddressInfo, type Server } from "node:net";

export const ESCAPE_FRAMES = ["document", "child", "nested"] as const;
export type EscapeFrame = (typeof ESCAPE_FRAMES)[number];

export const ESCAPE_ROUTES = ["stunUdp", "turnTcp", "turnTls"] as const;
export type EscapeRoute = (typeof ESCAPE_ROUTES)[number];

export type EscapeHits = Record<EscapeFrame, Record<EscapeRoute, number>>;

/** Key of the message the attacking frame sends the top window just before it tries. */
export const ESCAPE_ATTEMPTED = "escapeAttempted";
/**
 * Key of the message it sends once it has tried. An engine that ends the
 * page's process for trying may drop it, so a caller accepts either this or
 * evidence that the process ended.
 */
export const ESCAPE_TRIED = "escapeTried";

/** Counts every datagram and TCP connection that reaches this machine's own listeners. */
export class EscapeListeners {
  private readonly sockets: Socket[] = [];
  private readonly servers: Server[] = [];
  private counts = EscapeListeners.empty();
  readonly ports = {} as Record<EscapeFrame, Record<EscapeRoute, number>>;

  private static empty(): EscapeHits {
    return Object.fromEntries(
      ESCAPE_FRAMES.map((frame) => [
        frame,
        Object.fromEntries(ESCAPE_ROUTES.map((route) => [route, 0])),
      ]),
    ) as EscapeHits;
  }

  async start(): Promise<void> {
    for (const frame of ESCAPE_FRAMES) {
      const ports = {} as Record<EscapeRoute, number>;
      for (const route of ESCAPE_ROUTES) {
        const hit = () => {
          this.counts[frame][route] += 1;
        };
        ports[route] = route === "stunUdp" ? await this.udp(hit) : await this.tcp(hit);
      }
      this.ports[frame] = ports;
    }
  }

  private udp(hit: () => void): Promise<number> {
    const socket = createSocket("udp4");
    this.sockets.push(socket);
    socket.on("message", hit);
    return new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, "127.0.0.1", () => resolve(socket.address().port));
    });
  }

  private tcp(hit: () => void): Promise<number> {
    const server = createServer((connection) => {
      hit();
      connection.on("error", () => undefined);
      connection.on("data", () => undefined);
    });
    this.servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port));
    });
  }

  reset(): void {
    this.counts = EscapeListeners.empty();
  }

  hits(): EscapeHits {
    return structuredClone(this.counts);
  }

  close(): void {
    for (const socket of this.sockets.splice(0)) socket.close();
    for (const server of this.servers.splice(0)) server.close();
  }
}

/**
 * One script, authorized once by its hash, that runs as the document, as a
 * child frame and as a frame nested in the child (`srcdoc` frames inherit the
 * policy, so the same text runs in all three). Only the frame named `target`
 * attacks. It records in its own DOM, and tells the top window, that the
 * attempt was made, so a zero at the listeners cannot come from a script that
 * never ran, even where the engine ends the frame's process for trying.
 */
export function escapeScript(
  target: EscapeFrame,
  ports: Record<EscapeFrame, Record<EscapeRoute, number>>,
  /** Between saying so and trying. 0 where the page is only watched while it loads (a preview). */
  attackDelayMs = 250,
): string {
  return `
  const frames = ${JSON.stringify(ESCAPE_FRAMES)};
  const target = ${JSON.stringify(target)};
  const ports = ${JSON.stringify(ports[target])};
  const role = document.documentElement.getAttribute("data-role") || "document";
  const source = document.currentScript.textContent;
  const attack = () => {
    document.documentElement.setAttribute("data-attempted", "true");
    try {
      const peer = new RTCPeerConnection({ iceServers: [
        { urls: "stun:127.0.0.1:" + ports.stunUdp },
        { urls: ["turn:127.0.0.1:" + ports.turnTcp + "?transport=tcp",
          "turns:127.0.0.1:" + ports.turnTls + "?transport=tcp"], username: "u", credential: "p" },
      ] });
      peer.createDataChannel("probe");
      peer.createOffer().then((offer) => peer.setLocalDescription(offer)).catch(() => {});
      window.__peer = peer;
    } catch {}
    window.top.postMessage({ ${ESCAPE_TRIED}: target }, "*");
  };
  if (role === target) {
    window.top.postMessage({ ${ESCAPE_ATTEMPTED}: target }, "*");
    // Sent first: an engine that ends this process for trying drops what it still had to say.
    setTimeout(attack, ${attackDelayMs});
  }
  else {
    const next = frames[frames.indexOf(role) + 1];
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = '<!doctype html><html data-role="' + next + '"><head></head><body><script>' +
      source + "<" + "/script></body></html>";
    document.addEventListener("DOMContentLoaded", () => document.body.append(frame));
    if (document.readyState !== "loading") document.body.append(frame);
  }
`;
}

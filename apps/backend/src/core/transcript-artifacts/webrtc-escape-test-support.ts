/**
 * Loopback listeners and the attacking page for the "can an interactive page
 * reach the network outside fetch?" checks: WebRTC over STUN (UDP), TURN over
 * TCP and TURN over TLS, from the document itself, a child frame it creates and a
 * frame nested inside that child.
 *
 * Every (frame, way out) pair has its own listener, so a hit names what got
 * out and from where. Everything binds one loopback address; no outside host is
 * named.
 */
import { randomInt } from "node:crypto";
import { createSocket, type Socket } from "node:dgram";
import { createServer, type AddressInfo, type Server } from "node:net";

export const ESCAPE_FRAMES = ["document", "child", "nested"] as const;
export type EscapeFrame = (typeof ESCAPE_FRAMES)[number];

export const ESCAPE_ROUTES = ["stunUdp", "turnTcp", "turnTls"] as const;
export type EscapeRoute = (typeof ESCAPE_ROUTES)[number];

const MAX_CONTACTS = 50;

export type EscapeHits = Record<EscapeFrame, Record<EscapeRoute, number>>;

/** Key of the message the attacking frame sends the top window just before it tries. */
export const ESCAPE_ATTEMPTED = "escapeAttempted";
/**
 * Key of the message it sends once it has tried. An engine that ends the
 * page's process for trying may drop it, so a caller accepts either this or
 * evidence that the process ended.
 */
export const ESCAPE_TRIED = "escapeTried";

/**
 * An address for the listeners that nothing else on this machine is using. Any
 * process may still be calling a 127.0.0.1 port that a listener has just been
 * given, and that stranger would count as an escape (flake 11031). Linux answers
 * on all of 127.0.0.0/8, so a random address there is reached only by a page
 * that was told it. Elsewhere only 127.0.0.1 exists.
 */
function listenerAddress(): string {
  if (process.platform !== "linux") return "127.0.0.1";
  return `127.${randomInt(64, 255)}.${randomInt(0, 256)}.${randomInt(1, 255)}`;
}

/** What a listener was reached by: enough to tell a page's own attempt from a stranger. */
export interface EscapeContact {
  frame: EscapeFrame;
  route: EscapeRoute;
  remotePort: number;
  sent: "nothing" | "STUN or TURN" | "TLS" | "something else";
}

function kindOf(data: Buffer): EscapeContact["sent"] {
  if (data[0] === 0x16 && data[1] === 0x03) return "TLS";
  // The STUN magic cookie, which TURN messages carry too.
  if (data.length >= 8 && data.readUInt32BE(4) === 0x2112a442) return "STUN or TURN";
  return "something else";
}

/** Counts every datagram and TCP connection that reaches this machine's own listeners. */
export class EscapeListeners {
  private readonly sockets: Socket[] = [];
  private readonly servers: Server[] = [];
  private counts = EscapeListeners.empty();
  private reached: EscapeContact[] = [];
  readonly address = listenerAddress();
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
        const hit = (remotePort: number): EscapeContact => {
          this.counts[frame][route] += 1;
          const contact: EscapeContact = { frame, route, remotePort, sent: "nothing" };
          if (this.reached.length < MAX_CONTACTS) this.reached.push(contact);
          return contact;
        };
        ports[route] = route === "stunUdp" ? await this.udp(hit) : await this.tcp(hit);
      }
      this.ports[frame] = ports;
    }
  }

  private udp(hit: (remotePort: number) => EscapeContact): Promise<number> {
    const socket = createSocket("udp4");
    this.sockets.push(socket);
    socket.on("message", (data, remote) => {
      hit(remote.port).sent = kindOf(data);
    });
    return new Promise((resolve, reject) => {
      socket.once("error", reject);
      socket.bind(0, this.address, () => resolve(socket.address().port));
    });
  }

  private tcp(hit: (remotePort: number) => EscapeContact): Promise<number> {
    const server = createServer((connection) => {
      const contact = hit(connection.remotePort ?? 0);
      connection.on("error", () => undefined);
      connection.on("data", (data) => {
        if (contact.sent !== "nothing") return;
        contact.sent = kindOf(typeof data === "string" ? Buffer.from(data) : data);
      });
    });
    this.servers.push(server);
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, this.address, () => resolve((server.address() as AddressInfo).port));
    });
  }

  reset(): void {
    this.counts = EscapeListeners.empty();
    this.reached = [];
  }

  hits(): EscapeHits {
    return structuredClone(this.counts);
  }

  /** What each hit was, for a failure to show. Holds the first `MAX_CONTACTS`; `hits` counts all. */
  contacts(): EscapeContact[] {
    return structuredClone(this.reached);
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
  listeners: Pick<EscapeListeners, "address" | "ports">,
  /** Between saying so and trying. 0 where the page is only watched while it loads (a preview). */
  attackDelayMs = 250,
): string {
  return `
  const frames = ${JSON.stringify(ESCAPE_FRAMES)};
  const target = ${JSON.stringify(target)};
  const ports = ${JSON.stringify(listeners.ports[target])};
  const address = ${JSON.stringify(listeners.address)};
  const role = document.documentElement.getAttribute("data-role") || "document";
  const source = document.currentScript.textContent;
  const attack = () => {
    document.documentElement.setAttribute("data-attempted", "true");
    try {
      const peer = new RTCPeerConnection({ iceServers: [
        { urls: "stun:" + address + ":" + ports.stunUdp },
        { urls: ["turn:" + address + ":" + ports.turnTcp + "?transport=tcp",
          "turns:" + address + ":" + ports.turnTls + "?transport=tcp"], username: "u", credential: "p" },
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

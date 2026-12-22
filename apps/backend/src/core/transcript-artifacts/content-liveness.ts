/**
 * Lets the viewer notice that a running page has stopped: its script is in an
 * endless loop, or the browser ended the process it ran in (which also ends
 * the other pages that shared it, through no fault of theirs). Neither fires
 * an event in the page that embeds it.
 *
 * The content server adds one small script of its own to every document it
 * serves, ahead of everything the author wrote, and authorizes it by hash. It
 * is added while serving rather than when the page is prepared, so pages
 * published before this existed have it too; the stored bytes and the hash the
 * capability is bound to are unchanged. The viewer shell hands the script a
 * message port, pings it, and tells the host each time it answers
 * (content-shell.ts). The authored page never sees the port: the listener is
 * first and stops the event that carries it.
 */
import {
  ARTIFACT_FRAME_CHANNEL,
  ARTIFACT_LIVENESS,
} from "@orkestrator/protocol/artifact-frame-channel";

import { inlineScriptHash } from "./interactive-csp.js";

/**
 * Serialized with `toString()`, so it must stay self-contained.
 *
 * It keeps its own references to everything it uses, taken before any authored
 * code runs: by the time the port arrives the page may have replaced the
 * prototypes' methods and accessors, or `window.parent`, and could otherwise
 * take the port and answer for itself. Each answer repeats the ping's number.
 */
export function installLivenessResponder(channel: string, type: string): void {
  "use strict";
  document.currentScript?.remove();
  const shell = window.parent;
  const { apply } = Reflect;
  const getter = (name: string) =>
    Object.getOwnPropertyDescriptor(MessageEvent.prototype, name)!.get!;
  const sourceOf = getter("source");
  const dataOf = getter("data");
  const portsOf = getter("ports");
  const stop = Event.prototype.stopImmediatePropagation;
  const send = MessagePort.prototype.postMessage;
  const listen = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")!.set!;
  let connected = false;
  window.addEventListener(
    "message",
    (event) => {
      // `isTrusted` cannot be redefined, and is false for an event the page made up.
      if (connected || !event.isTrusted || apply(sourceOf, event, []) !== shell) return;
      const data = apply(dataOf, event, []) as { channel?: unknown; type?: unknown } | null;
      if (!data || data.channel !== channel || data.type !== type) return;
      apply(stop, event, []);
      const port = (apply(portsOf, event, []) as readonly MessagePort[])[0];
      if (!port) return;
      connected = true;
      apply(listen, port, [(ping: MessageEvent) => apply(send, port, [apply(dataOf, ping, [])])]);
    },
    true,
  );
}

const LIVENESS_SCRIPT = `(${installLivenessResponder.toString()})(${JSON.stringify(ARTIFACT_FRAME_CHANNEL)},${JSON.stringify(ARTIFACT_LIVENESS)});`;
export const LIVENESS_SCRIPT_HASH = inlineScriptHash(LIVENESS_SCRIPT);
export const LIVENESS_ELEMENT = `<script>${LIVENESS_SCRIPT}</script>`;
const LIVENESS_BYTES = Buffer.from(LIVENESS_ELEMENT, "latin1");

/** The document's opening tags are short; a longer prologue is not searched. */
const PROLOGUE_BYTES = 64 * 1024;
const SKIPPED = /^(?:\s+|<!--(?:>|->|[\s\S]*?--!?>)|<!(?!--)[^>]*>)/;
const OPENING_TAG = (name: string) =>
  new RegExp(`^<${name}(?=[\\s/>])(?:"[^"]*"|'[^']*'|[^"'>])*>`, "i");
const HTML_TAG = OPENING_TAG("html");
const HEAD_TAG = OPENING_TAG("head");

/**
 * Byte offset just inside `<head>`: after the doctype, comments and the
 * opening tags that are present. Without a head tag it is where the parser
 * would open one. Read as Latin-1, so offsets are byte offsets.
 */
function headStart(document: Uint8Array): number {
  const text = Buffer.from(
    document.buffer,
    document.byteOffset,
    Math.min(document.byteLength, PROLOGUE_BYTES),
  ).toString("latin1");
  let offset = text.startsWith("\u00ef\u00bb\u00bf") ? 3 : 0;
  const skip = () => {
    for (let match = SKIPPED.exec(text.slice(offset)); match;) {
      offset += match[0].length;
      match = SKIPPED.exec(text.slice(offset));
    }
  };
  skip();
  for (const tag of [HTML_TAG, HEAD_TAG]) {
    const match = tag.exec(text.slice(offset));
    if (!match) continue;
    offset += match[0].length;
    if (tag === HTML_TAG) skip();
  }
  return offset;
}

/** The document with the liveness script first in its head. */
export function withLivenessResponder(document: Uint8Array): Buffer {
  const offset = headStart(document);
  return Buffer.concat([document.subarray(0, offset), LIVENESS_BYTES, document.subarray(offset)]);
}

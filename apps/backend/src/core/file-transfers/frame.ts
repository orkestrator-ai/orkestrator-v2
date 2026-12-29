import { transient } from "./errors.js";

/**
 * One message of the data route: the length of its JSON header, the header,
 * then the raw bytes. Requests and answers have the same form.
 */
export const MAX_FRAME_HEADER_BYTES = 256 * 1024;

export function encodeFrameHeader(header: object): Buffer {
  const json = Buffer.from(JSON.stringify(header));
  if (json.length > MAX_FRAME_HEADER_BYTES) throw new Error("A transfer message is too large.");
  return json;
}

export function frame(header: Buffer, data?: Uint8Array): Buffer {
  const length = Buffer.allocUnsafe(4);
  length.writeUInt32LE(header.length);
  return Buffer.concat(data ? [length, header, data] : [length, header]);
}

export function parseFrame(message: Buffer): {
  json: Buffer;
  header: Record<string, unknown>;
  data: Buffer;
} {
  const length = message.length >= 4 ? message.readUInt32LE(0) : -1;
  if (length < 2 || length > MAX_FRAME_HEADER_BYTES || message.length < 4 + length)
    throw transient("protocol", "The other machine's answer was not understood.");
  const json = message.subarray(4, 4 + length);
  let header: unknown;
  try {
    header = JSON.parse(json.toString("utf8"));
  } catch {
    header = null;
  }
  if (typeof header !== "object" || header === null || Array.isArray(header))
    throw transient("protocol", "The other machine's answer was not understood.");
  return { json, header: header as Record<string, unknown>, data: message.subarray(4 + length) };
}

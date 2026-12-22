import type { ServerResponse } from "node:http";
import { recordTiming } from "@orkestrator/protocol/node/open-timing";
import { answeredCommand, timingCommand, timingId } from "@orkestrator/protocol/open-timing";

const pending = new WeakMap<ServerResponse, RelayTiming>();
/**
 * One relayed invoke on the command node. Every field other than the start
 * is set only by the path that observed it, so a sample never reports a
 * default as if it had been measured.
 */
export interface RelayTiming {
  /** Upstream answered with headers, or failed (`upstreamFailed`). */
  headersAt?: number;
  upstreamFailed?: boolean;
  /** How the body reached the client. */
  mode?: "buffered" | "overflow" | "stream" | "pipe";
  /** End of holding the body (buffered) or its prefix (overflow). */
  encodeAt?: number;
  /** Start of writing to the client. */
  writeAt?: number;
  /** Bytes held before writing (the whole body, or the overflowed prefix). */
  bytes?: number;
  coding?: string;
  noSlot?: boolean;
}
export function relayTiming(response: ServerResponse) {
  return pending.get(response);
}
/** The upstream fetch failed: its wait belongs to the upstream hop. */
export function relayUpstreamFailed(response: ServerResponse) {
  const timing = pending.get(response);
  if (!timing) return;
  timing.headersAt ??= performance.now();
  timing.upstreamFailed = true;
}
/** The held prefix outgrew its reservation and is flushed as identity. */
export function relayOverflowed(response: ServerResponse, heldBytes: number) {
  const timing = pending.get(response);
  if (!timing) return;
  timing.mode = "overflow";
  timing.bytes = heldBytes;
  timing.encodeAt = timing.writeAt = performance.now();
  timing.coding = "identity";
}
/** The response is piped unbuffered: identity, or in the coding the leaf gave it. */
export function relayPiped(response: ServerResponse, coding = "identity") {
  const timing = pending.get(response);
  if (!timing) return;
  timing.mode = "pipe";
  timing.coding = coding;
}
export function startRelayTiming(
  response: ServerResponse,
  entries: readonly { command: string; openId?: string }[],
  closed?: AbortSignal,
) {
  const started = performance.now();
  const timing: RelayTiming = {};
  pending.set(response, timing);
  // Batches share the upstream and client hops. Retain no arguments.
  const ids = entries.map((entry) => ({ command: entry.command, openId: timingId(entry.openId) }));
  let emitted = false;
  const emit = (finished: boolean) => {
    if (emitted) return;
    emitted = true;
    const end = performance.now();
    const headersAt = timing.headersAt;
    // A single command the leaf answered is named by the leaf's registry; a
    // batch shares one status, so only the fixed read list names its entries.
    const answered = finished && ids.length === 1 && response.statusCode === 200;
    const outcome = timing.upstreamFailed
      ? "upstream-failed"
      : !finished
        ? "aborted"
        : headersAt === undefined
          ? "refused"
          : "answered";
    const writeFrom = timing.writeAt ?? headersAt;
    for (const { command, openId } of ids) {
      recordTiming(
        "relay.slow",
        end - started,
        {
          openId,
          batch: ids.length,
          outcome,
          mode: timing.mode,
          upstreamMs: (headersAt ?? end) - started,
          bufferMs:
            headersAt !== undefined && timing.encodeAt !== undefined
              ? timing.encodeAt - headersAt
              : undefined,
          bufferedBytes: timing.bytes,
          encodeMs:
            timing.encodeAt !== undefined && timing.writeAt !== undefined
              ? timing.writeAt - timing.encodeAt
              : undefined,
          writeMs: writeFrom === undefined ? undefined : end - writeFrom,
          coding: timing.coding,
          noSlot: timing.noSlot,
        },
        answered ? answeredCommand(command, true) : timingCommand(command),
      );
    }
  };
  response.once("finish", () => emit(true));
  // A client that disconnects never finishes; a slow relay must still count.
  // The relay's own close signal (aborted when the response closes) says so
  // without another listener on the response.
  closed?.addEventListener("abort", () => emit(response.writableFinished), { once: true });
}

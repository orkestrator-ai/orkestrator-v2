import type { ServerResponse } from "node:http";
import { recordTiming } from "@orkestrator/protocol/node/open-timing";
import { timingCommand, timingId } from "@orkestrator/protocol/open-timing";

const pending = new WeakMap<ServerResponse, RelayTiming>();
interface RelayTiming {
  headersAt: number;
  encodeAt?: number;
  writeAt?: number;
  bytes: number;
  coding: string;
  noSlot: boolean;
}
export function relayTiming(response: ServerResponse) {
  return pending.get(response);
}
export function startRelayTiming(
  response: ServerResponse,
  entries: readonly { command: string; openId?: string }[],
) {
  const started = performance.now();
  const timing: RelayTiming = { headersAt: started, bytes: 0, coding: "identity", noSlot: false };
  pending.set(response, timing);
  // Batches share the upstream and client hops. Retain no arguments.
  const names = entries.map((entry) => ({
    command: timingCommand(entry.command),
    openId: timingId(entry.openId),
  }));
  response.once("finish", () => {
    const end = performance.now();
    const write = timing.writeAt ?? timing.headersAt;
    const encode = timing.encodeAt ?? write;
    for (const { command, openId } of names) {
      recordTiming(
        "relay.slow",
        end - started,
        {
          openId,
          batch: names.length,
          upstreamMs: timing.headersAt - started,
          bufferMs: encode - timing.headersAt,
          bufferedBytes: timing.bytes,
          encodeMs: write - encode,
          writeMs: end - write,
          coding: timing.coding,
          noSlot: timing.noSlot,
        },
        command,
      );
    }
  });
}

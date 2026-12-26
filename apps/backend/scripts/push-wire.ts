/**
 * Bytes on the wire per streamed update (push-events.md, "Bytes per streamed
 * update"):
 *
 *   mise exec -- bun apps/backend/scripts/push-wire.ts [--seconds 60]
 *
 * Streams pseudo-prose through the push acceptance fixture with event-stream
 * compression on, to one lean viewer that is up to date, and prints what each
 * update cost at the socket as JSON. Loopback and in-process fakes only: no
 * provider runs and the data directory is temporary.
 */
import { parseArgs } from "node:util";
import { runStreamingWire } from "../tests/push-acceptance-fixture.js";

const { values: args } = parseArgs({
  options: { seconds: { type: "string", default: "60" } },
});
const seconds = Number(args.seconds);
process.stdout.write(`${JSON.stringify(await runStreamingWire({ seconds }), null, 2)}\n`);

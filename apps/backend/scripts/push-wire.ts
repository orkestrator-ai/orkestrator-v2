/**
 * Bytes on the wire per streamed update (push-events.md, "Bytes per streamed
 * update"):
 *
 *   mise exec -- bun apps/backend/scripts/push-wire.ts [--seconds 60]
 *
 * Streams pseudo-prose through the push acceptance fixture with event-stream
 * compression on, to one lean viewer that is up to date, and prints as JSON
 * what each update cost at the socket: `read` for a viewer that is told to
 * read, `inline` for one that takes the delta in its push frame. Loopback and in-process fakes only: no
 * provider runs and the data directory is temporary.
 */
import { parseArgs } from "node:util";
import { runStreamingWire } from "../tests/push-acceptance-fixture.js";

const { values: args } = parseArgs({
  options: { seconds: { type: "string", default: "60" } },
});
const seconds = Number(args.seconds);
const read = await runStreamingWire({ seconds });
const inline = await runStreamingWire({ seconds, viewer: { inline: true } });
process.stdout.write(`${JSON.stringify({ read, inline }, null, 2)}\n`);

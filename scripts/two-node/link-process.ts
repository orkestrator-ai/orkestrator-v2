/**
 * Helper processes of `scripts/benchmark-file-transfers.ts`, one job each so
 * that no measurement shares a thread with another:
 *
 * - `link`: the simulated link in front of a backend, with TLS when it is
 *   given a certificate. Obeys `cut`, `restore`, `speed <Mbit/s> <round trip
 *   ms>` and `bytes` on its input.
 * - `file`: a plain HTTP server for one folder, the speed to compare with.
 *
 * Prints `ready <port>` once it can serve, and ends when its input closes.
 */
import { readFileSync } from "node:fs";
import { connect, type AddressInfo } from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { createServer } from "node:tls";

import {
  simulateLink,
  type SimulatedLink,
} from "../../apps/backend/src/core/file-transfers/link-test-support.ts";

const [job, ...args] = process.argv.slice(2);

function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** TLS in front of the simulated link, so that the link carries what a real one would. */
async function secure(
  link: () => SimulatedLink,
  host: string,
  port: number,
  tls: string,
): Promise<number> {
  const server = createServer(
    { cert: readFileSync(`${tls}.crt`), key: readFileSync(`${tls}.key`) },
    (client) => {
      const inner = connect(link().port, "127.0.0.1");
      client.on("error", () => inner.destroy());
      inner.on("error", () => client.destroy());
      client.on("close", () => inner.destroy());
      inner.on("close", () => client.destroy());
      client.pipe(inner);
      inner.pipe(client);
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, resolve);
  });
  return (server.address() as AddressInfo).port;
}

if (job === "file") {
  const folder = args[0]!;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) =>
      new Response(Bun.file(path.join(folder, path.basename(new URL(request.url).pathname)))),
  });
  process.stdin.on("end", () => process.exit(0)).resume();
  say(`ready ${server.port}`);
} else if (job === "link") {
  const [target, host = "127.0.0.1", port = "0", tls] = args;
  const link = await simulateLink({ targetPort: Number(target) });
  const input = createInterface({ input: process.stdin });
  input.on("line", (line) => {
    const [order, ...values] = line.split(" ");
    if (order === "cut") link.cut();
    else if (order === "restore") link.restore();
    else if (order === "speed") link.change(Number(values[0]) * 1e6, Number(values[1]));
    say(`bytes ${link.bytes}`);
  });
  input.on("close", () => process.exit(0));
  say(`ready ${tls ? await secure(() => link, host, Number(port), tls) : link.port}`);
} else {
  throw new Error("Expected `link` or `file`.");
}

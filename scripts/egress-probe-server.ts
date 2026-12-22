/**
 * Two bounded, fixed-response host listeners for egress qualification
 * (`scripts/qualify-egress-gateway.sh`).
 *
 *   bun scripts/egress-probe-server.ts --bind <address> --ports-file <path>
 *
 * Never reads or serves files from the invocation directory. Ports are
 * allocated by the listening sockets themselves, then published atomically
 * for the caller. `--bind` is an IP address and nothing is looked up, so a
 * slow resolver cannot delay the ports file (flake 5961).
 */
import { renameSync, writeFileSync } from "node:fs";
import { isIP } from "node:net";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: { bind: { type: "string" }, "ports-file": { type: "string" } },
});
const { bind, "ports-file": portsFile } = values;
if (!bind || !isIP(bind) || !portsFile) {
  console.error("usage: egress-probe-server.ts --bind <IP address> --ports-file <path>");
  process.exit(2);
}

const listen = () =>
  Bun.serve({
    hostname: bind,
    port: 0,
    // Seconds: a connection that sends nothing does not stay open.
    idleTimeout: 2,
    fetch: (request) =>
      new URL(request.url).pathname === "/probe"
        ? new Response("egress-probe\n", { headers: { "Content-Type": "text/plain" } })
        : new Response("not found\n", { status: 404, headers: { "Content-Type": "text/plain" } }),
  });

// Both listen before the ports are published; they serve until the caller stops this process.
const ports = [listen(), listen()].map((server) => server.port);
const temporary = `${portsFile}.tmp`;
writeFileSync(temporary, `${ports.join(" ")}\n`);
renameSync(temporary, portsFile);

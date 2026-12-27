/**
 * Whether a browser engine shows each frame of an event stream coded with a
 * 256 KiB compression memory as soon as it is sent (ork-1176; results in
 * docs/development/remote-bandwidth.md, "A longer compression memory"):
 *
 *   bun e2e/agent-testing/stream-window-browsers.ts \
 *     [--engines chromium,firefox,webkit,electron] [--frames 600] [--out result.json]
 *
 *   bun e2e/agent-testing/stream-window-browsers.ts --serve 34992
 *
 * The second form is for a browser Playwright cannot drive, such as an iPhone's: it
 * serves a page on loopback that runs the same check and shows the result, to be
 * published with `tailscale serve`. Ctrl+C stops it.
 *
 * A server of its own on loopback flushes each frame and sends the next only once
 * the page has read the last, so one held-back frame stops the run and is
 * counted. The frames together pass the 256 KiB memory. Each engine is asked over
 * plain HTTP on loopback, plain HTTP on another host name (what a phone on a
 * plain tailnet address has) and HTTPS, because engines offer brotli and zstd by
 * origin. Only a coding the browser offered is served.
 *
 * Electron here is this repository's own binary with a blank page, headless on
 * Linux. Nothing touches a profile, a provider or a network address.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Transform } from "node:stream";
import { parseArgs } from "node:util";
import { constants, createBrotliCompress, createGzip, createZstdCompress } from "node:zlib";
import { _electron, chromium, firefox, webkit, type Page } from "@playwright/test";
import { loopbackCertificate } from "./gateway-front";
import { seededRandom } from "./remote-bandwidth-meter";

const { values: args } = parseArgs({
  options: {
    engines: { type: "string", default: "chromium,firefox,webkit,electron" },
    frames: { type: "string", default: "600" },
    out: { type: "string" },
    serve: { type: "string" },
  },
});
const FRAMES = Number(args.frames);
/** A frame the page has not read by then was held back. */
const HELD_MS = 2_000;
const OTHER_HOST = "phone.test";
const CODINGS: Record<string, () => Transform> = {
  gzip: () => createGzip({ windowBits: 13, memLevel: 7, flush: constants.Z_SYNC_FLUSH }),
  br: () =>
    createBrotliCompress({
      flush: constants.BROTLI_OPERATION_FLUSH,
      params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_LGWIN]: 18 },
    }),
  zstd: () =>
    createZstdCompress({
      flush: constants.ZSTD_e_flush,
      params: { [constants.ZSTD_c_compressionLevel]: 3, [constants.ZSTD_c_windowLog]: 18 },
    }),
};

let stream: Transform | null = null;
const random = seededRandom(1176);
/** About 700 bytes that do not repeat, the size of a streamed update. */
const filler = () =>
  Array.from({ length: 87 }, () =>
    Math.floor(random() * 0x7fffffff)
      .toString(36)
      .padStart(7, "0"),
  ).join(" ");

function handle(request: IncomingMessage, response: ServerResponse) {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/events") {
    const coding = url.searchParams.get("coding")!;
    response.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store, no-transform",
      "content-encoding": coding,
    });
    stream = CODINGS[coding]!();
    stream.pipe(response);
    stream.write(": connected\n\n");
    return;
  }
  if (url.pathname === "/emit") {
    stream?.write(`data: ${url.searchParams.get("id")} ${filler()}\n\n`);
    response.writeHead(204).end();
    return;
  }
  const offered = String(request.headers["accept-encoding"] ?? "");
  if (url.pathname === "/check") {
    const codings = Object.keys(CODINGS).filter((name) => offered.includes(name));
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(`<!doctype html><meta name="viewport" content="width=device-width">
<title>Stream check</title><pre id="out">Offers: ${offered}\n</pre><script>
const lockstep = ${lockstep.toString()};
const say = (line) => (document.getElementById("out").textContent += line + "\\n");
(async () => {
  for (const coding of ${JSON.stringify(codings)}) for (const reader of ["fetch", "EventSource"]) {
    const result = await lockstep({ coding, reader, frames: ${FRAMES}, heldMs: ${HELD_MS} });
    say(coding + ", " + reader + ": " + JSON.stringify(result));
  }
  say("Done");
})().catch((error) => say("Failed: " + error));
</script>`);
    return;
  }
  response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
  response.end(`<!doctype html><title>${offered}</title>`);
}

/** Runs in the page: one frame at a time, by either way a client reads a stream. */
async function lockstep(input: { coding: string; frames: number; reader: string; heldMs: number }) {
  const waiting = new Map<string, () => void>();
  let text = "";
  const read = (chunk: string) => {
    text += chunk;
    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const id = /^data: (\S+)/.exec(text.slice(0, end))?.[1];
      text = text.slice(end + 2);
      if (id) waiting.get(id)?.();
    }
  };
  const url = `/events?coding=${input.coding}`;
  let stop = () => {};
  let failure = "";
  if (input.reader === "EventSource") {
    const source = new EventSource(url);
    source.onmessage = (event) => read(`data: ${event.data}\n\n`);
    await new Promise<void>((resolve) => {
      source.onopen = () => resolve();
      source.onerror = () => resolve();
      setTimeout(resolve, input.heldMs);
    });
    stop = () => source.close();
  } else {
    const response = await fetch(url);
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    void (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        read(value);
      }
    })().catch((error: unknown) => {
      failure = String(error);
    });
    stop = () => void reader.cancel().catch(() => undefined);
  }
  const delays: number[] = [];
  let held = 0;
  for (let frame = 0; frame < input.frames && held === 0; frame += 1) {
    const id = `${input.reader}-${frame}`;
    const startedAt = performance.now();
    const arrived = new Promise<boolean>((resolve) => {
      waiting.set(id, () => resolve(true));
      setTimeout(() => resolve(false), input.heldMs);
    });
    await fetch(`/emit?id=${id}`, { method: "POST" });
    if (await arrived) delays.push(performance.now() - startedAt);
    else held += 1;
    waiting.delete(id);
  }
  stop();
  delays.sort((first, second) => first - second);
  const at = (share: number) =>
    Math.round((delays[Math.ceil(share * delays.length) - 1] ?? 0) * 10) / 10;
  return { delivered: delays.length, held, p50Ms: at(0.5), maxMs: at(1), failure };
}

async function launch(engine: string, directory: string) {
  if (engine === "electron") {
    const main = path.join(directory, "main.cjs");
    await writeFile(
      main,
      `const { app, BrowserWindow } = require("electron");
app.commandLine.appendSwitch("ignore-certificate-errors");
app.whenReady().then(() => new BrowserWindow({ show: false }).loadURL("about:blank"));`,
    );
    const require = createRequire(
      path.resolve(import.meta.dirname, "../../apps/desktop/package.json"),
    );
    const app = await _electron.launch({
      executablePath: require("electron") as unknown as string,
      args: [
        ...(process.platform === "linux" ? ["--headless", "--ozone-platform=headless"] : []),
        `--host-resolver-rules=MAP ${OTHER_HOST} 127.0.0.1`,
        `--user-data-dir=${path.join(directory, "electron")}`,
        main,
      ],
    });
    const version = await app.evaluate(
      () => `Electron ${process.versions.electron}, Chromium ${process.versions.chrome}`,
    );
    return { page: await app.firstWindow(), version, close: () => app.close(), otherHost: true };
  }
  const browser =
    engine === "firefox"
      ? await firefox.launch({ firefoxUserPrefs: { "network.dns.localDomains": OTHER_HOST } })
      : engine === "webkit"
        ? await webkit.launch()
        : await chromium.launch({ args: [`--host-resolver-rules=MAP ${OTHER_HOST} 127.0.0.1`] });
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  return {
    page: await context.newPage(),
    version: `${engine} ${browser.version()}`,
    close: () => browser.close(),
    // WebKit has no switch to resolve another name to loopback.
    otherHost: engine !== "webkit",
  };
}

const listen = (server: ReturnType<typeof createServer>) =>
  new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)),
  );

async function checkEngines() {
  const directory = await mkdtemp(path.join(os.tmpdir(), "stream-window-browsers-"));
  const plain = createServer(handle);
  const secure = createSecureServer(loopbackCertificate(), handle);
  const results: Record<string, unknown>[] = [];
  try {
    const [plainPort, securePort] = [await listen(plain), await listen(secure)];
    for (const engine of args.engines.split(",")) {
      const { page, version, close, otherHost } = await launch(engine, directory);
      try {
        const origins = {
          "http, loopback": `http://127.0.0.1:${plainPort}/`,
          ...(otherHost ? { "http, other host": `http://${OTHER_HOST}:${plainPort}/` } : {}),
          https: `https://127.0.0.1:${securePort}/`,
        };
        for (const [origin, url] of Object.entries(origins)) {
          await (page as Page).goto(url);
          const offered = await page.title();
          const names = offered.split(",").map((name) => name.trim().split(";")[0]!);
          for (const coding of Object.keys(CODINGS).filter((name) => names.includes(name))) {
            for (const reader of ["fetch", "EventSource"]) {
              const outcome = await page.evaluate(lockstep, {
                coding,
                frames: FRAMES,
                reader,
                heldMs: HELD_MS,
              });
              results.push({ version, origin, offered, coding, reader, ...outcome });
            }
          }
          console.log(`${version}; ${origin}: offers "${offered}"`);
        }
      } finally {
        await close();
      }
    }
    for (const {
      version,
      origin,
      coding,
      reader,
      delivered,
      held,
      p50Ms,
      maxMs,
      failure,
    } of results) {
      console.log(
        [version, origin, coding, reader, delivered, held, p50Ms, maxMs, failure].join(" | "),
      );
    }
    if (args.out) await writeFile(args.out, `${JSON.stringify(results, null, 2)}\n`);
  } finally {
    plain.closeAllConnections();
    secure.closeAllConnections();
    plain.close();
    secure.close();
    await rm(directory, { recursive: true, force: true });
  }
}

if (args.serve) {
  createServer(handle).listen(Number(args.serve), "127.0.0.1", () =>
    console.log(`Open /check on http://127.0.0.1:${args.serve}; Ctrl+C stops it.`),
  );
} else await checkEngines();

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
 * counted; a connection that breaks or stops answering is a `failure` instead, and
 * makes the command fail. The check itself is `stream-window-check.ts`. The frames
 * together pass the 256 KiB memory. Each engine is asked over
 * plain HTTP on loopback, plain HTTP on another host name (what a phone on a
 * plain tailnet address has) and HTTPS, because engines offer brotli and zstd by
 * origin. Only a coding the browser offered is served.
 *
 * Electron here is this repository's own binary with a blank page, headless on
 * Linux. Nothing touches a profile, a provider or a network address.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { _electron, chromium, firefox, webkit, type Page } from "@playwright/test";
import { electronSpecEnvironment } from "./electron-spec-environment";
import { loopbackCertificate } from "./gateway-front";
import { CHECKED_CODINGS, lockstep, streamCheckHandler } from "./stream-window-check";

const { values: args } = parseArgs({
  options: {
    engines: { type: "string", default: "chromium,firefox,webkit,electron" },
    frames: { type: "string", default: "600" },
    out: { type: "string" },
    serve: { type: "string" },
  },
});
const LIMITS = { frames: Number(args.frames), heldMs: 2_000, answerMs: 15_000 };
const handle = streamCheckHandler(LIMITS);
const OTHER_HOST = "phone.test";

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
      env: electronSpecEnvironment(process.env),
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
          for (const coding of CHECKED_CODINGS.filter((name) => names.includes(name))) {
            for (const reader of ["fetch", "EventSource"]) {
              const outcome = await page.evaluate(lockstep, { coding, reader, ...LIMITS });
              if (outcome.failure) process.exitCode = 1;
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

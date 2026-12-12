import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import process from "node:process";
import { chromium, type Page, type Request } from "@playwright/test";

/**
 * Network-bytes ticket 2037, live: how many invoke requests, and how many
 * request-header bytes, a real browser spends on the gateway for three
 * windows of ordinary use, against an isolated `dev:test` profile.
 *
 * - `project-open`: the fixture project ("origin") is clicked in the sidebar;
 *   the window runs until `--settle-ms` after the click.
 * - `idle`: nothing is touched for `--idle-ms`; figures are also given per
 *   minute.
 * - `resync`: the browser reaches the gateway through a loopback TCP relay in
 *   this script. The relay cuts every connection and refuses new ones for
 *   `--offline-ms` (a network blip: Chromium's offline emulation leaves an
 *   open event stream alone), then lets them through again; the window runs
 *   `--settle-ms` past that. The event stream's reconnect would replay what
 *   it missed, so the relay drops its resume cursor (`since` and
 *   `Last-Event-ID`, which `EventSource` sends itself) as a replay
 *   miss would: the client then runs its reconnect resync (the manifest
 *   read, the snapshot reads it causes and the presentation re-reads).
 *
 * Run it once against a profile started with `ORKESTRATOR_INVOKE_BATCH=off`
 * (single invokes, what every build before the ticket sent) and once against
 * one started without it. The profile, its sign-in and its cleanup are the
 * caller's (`dev:test`, `dev:stop`, `dev:reset`). Figures are counts and
 * sizes; the report names commands but never holds arguments, answers,
 * tokens or the sign-in link.
 *
 *   mise exec -- bun scripts/invoke-batch-live.ts --profile nb2037 --label off \
 *     [--idle-ms 60000] [--settle-ms 8000] [--offline-ms 3000] \
 *     [--out output/benchmarks/invoke-batch-live-off.json]
 */

interface Options {
  profile: string;
  label: string;
  idleMs: number;
  settleMs: number;
  offlineMs: number;
  out: string;
}

function parseOptions(argv: string[]): Options {
  const options: Partial<Options> = { idleMs: 60_000, settleMs: 8_000, offlineMs: 3_000 };
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]!;
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${name}`);
    if (name === "--profile" || name === "--label") {
      if (!/^[a-z0-9-]{1,40}$/.test(value)) throw new Error(`${name} takes a short lowercase name`);
      options[name === "--profile" ? "profile" : "label"] = value;
    } else if (name === "--idle-ms" || name === "--settle-ms" || name === "--offline-ms") {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 500) throw new Error(`${name} needs ms >= 500`);
      if (name === "--idle-ms") options.idleMs = parsed;
      else if (name === "--settle-ms") options.settleMs = parsed;
      else options.offlineMs = parsed;
    } else if (name === "--out") options.out = value;
    else throw new Error(`Unknown option ${name}`);
  }
  if (!options.profile) throw new Error("--profile is required");
  options.label ??= "head";
  options.out ??= `output/benchmarks/invoke-batch-live-${options.label}.json`;
  return options as Options;
}

/** The JSON object a `mise run <task> --json` printed, after mise's own lines. */
function miseJson(args: string[]): Record<string, unknown> {
  const raw = execFileSync("mise", ["run", ...args, "--json"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  return JSON.parse(raw.slice(raw.indexOf("{"))) as Record<string, unknown>;
}

/** A loopback TCP relay to the gateway that can drop every connection at once. */
async function startRelay(target: URL) {
  const sockets = new Set<net.Socket>();
  let refusing = false;
  let expireCursor = false;
  // Replaces the main stream's resume cursor with one the gateway cannot
  // honour, so it answers reconcile-required: the replay-miss path a client
  // takes after a long outage. Only the request line is touched.
  const staleCursor = (requestLine: string): string => {
    const [method, path, version] = requestLine.split(" ");
    if (method !== "GET" || !path?.startsWith("/__orkestrator/events") || !version) {
      return requestLine;
    }
    const url = new URL(path, "http://relay.invalid");
    url.searchParams.set("since", "stale");
    return `${method} ${url.pathname}${url.search} ${version}`;
  };
  const server = net.createServer((client) => {
    if (refusing) {
      client.destroy();
      return;
    }
    const upstream = net.connect(Number(target.port), target.hostname);
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
    }
    client.on("close", () => upstream.destroy());
    upstream.on("close", () => client.destroy());
    client.on("data", (chunk: Buffer) => {
      if (!expireCursor) {
        upstream.write(chunk);
        return;
      }
      const text = chunk.toString("latin1");
      if (!text.includes("GET /__orkestrator/events")) {
        upstream.write(chunk);
        return;
      }
      if (process.env.INVOKE_BATCH_LIVE_DEBUG === "1") {
        const line = text.slice(0, text.indexOf("\r\n"));
        process.stderr.write(
          `events request: ${line.replace(/since=[^& ]*/, "since=…").slice(0, 160)} last-event-id=${/\r\nlast-event-id:/i.test(text)}\n`,
        );
      }
      const end = text.indexOf("\r\n");
      const rewritten = (staleCursor(text.slice(0, end)) + text.slice(end)).replace(
        /\r\nlast-event-id:[^\r\n]*/i,
        "\r\nlast-event-id: stale",
      );
      upstream.write(Buffer.from(rewritten, "latin1"));
    });
    upstream.pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}`,
    cut(): void {
      refusing = true;
      for (const socket of Array.from(sockets)) socket.destroy();
    },
    restore(options: { expireCursor: boolean }): void {
      refusing = false;
      expireCursor = options.expireCursor;
    },
    close(): Promise<void> {
      for (const socket of Array.from(sockets)) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

interface Sample {
  phase: string;
  batch: boolean;
  entries: number;
  commands: string[];
  requestHeaderBytes: number;
  requestBodyBytes: number;
  responseHeaderBytes: number;
  responseBodyBytes: number;
}

function invokeShape(request: Request): { batch: boolean; commands: string[] } {
  try {
    const body = request.postDataJSON() as {
      command?: unknown;
      batch?: Array<{ command?: unknown }>;
    };
    if (Array.isArray(body?.batch)) {
      return { batch: true, commands: body.batch.map((entry) => String(entry?.command ?? "")) };
    }
    return { batch: false, commands: [String(body?.command ?? "")] };
  } catch {
    // A gzip-coded body cannot be read here: one call of unknown name.
    return { batch: false, commands: ["(coded)"] };
  }
}

function summarize(samples: Sample[], phase: string, durationMs: number) {
  const inPhase = samples.filter((sample) => sample.phase === phase);
  const sum = (key: keyof Sample) =>
    inPhase.reduce((total, sample) => total + (sample[key] as number), 0);
  const commands: Record<string, number> = {};
  for (const sample of inPhase) {
    for (const command of sample.commands) commands[command] = (commands[command] ?? 0) + 1;
  }
  return {
    durationMs,
    requests: inPhase.length,
    batches: inPhase.filter((sample) => sample.batch).length,
    commandsCarried: sum("entries"),
    requestHeaderBytes: sum("requestHeaderBytes"),
    requestBodyBytes: sum("requestBodyBytes"),
    responseHeaderBytes: sum("responseHeaderBytes"),
    responseBodyBytes: sum("responseBodyBytes"),
    perMinute: {
      requests: Math.round((inPhase.length * 60_000) / durationMs),
      requestHeaderBytes: Math.round((sum("requestHeaderBytes") * 60_000) / durationMs),
    },
    commands: Object.fromEntries(Object.entries(commands).sort()),
  };
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const status = miseJson(["dev:status", "--profile", options.profile]);
  if (status.status !== "ready") throw new Error(`Profile ${options.profile} is not ready.`);
  const login = miseJson(["dev:login", "--profile", options.profile]);
  const loginUrl = new URL(String(login.loginUrl));
  const relay = await startRelay(loginUrl);
  const relayedLogin = `${relay.origin}${loginUrl.pathname}${loginUrl.search}`;
  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page: Page = await context.newPage();
  const samples: Sample[] = [];
  const pending = new Set<Promise<void>>();
  let phase = "load";
  page.on("requestfinished", (request) => {
    if (!request.url().endsWith("/__orkestrator/invoke")) return;
    const tagged = phase;
    const shape = invokeShape(request);
    const read = request
      .sizes()
      .then((sizes) => {
        samples.push({
          phase: tagged,
          batch: shape.batch,
          entries: shape.commands.length,
          commands: shape.commands,
          requestHeaderBytes: sizes.requestHeadersSize,
          requestBodyBytes: sizes.requestBodySize,
          responseHeaderBytes: sizes.responseHeadersSize,
          responseBodyBytes: sizes.responseBodySize,
        });
      })
      .catch(() => undefined)
      .finally(() => pending.delete(read));
    pending.add(read);
  });
  const durations: Record<string, number> = {};
  const window = async (name: string, run: () => Promise<void>) => {
    phase = name;
    const startedAt = Date.now();
    await run();
    durations[name] = Date.now() - startedAt;
    phase = "between";
  };

  try {
    await window("load", async () => {
      await page.goto(relayedLogin);
      await page.waitForTimeout(options.settleMs);
    });
    // A profile without Docker access or agent sign-ins shows startup notices
    // ("Continue without Docker", "Continue without Claude"); they are not
    // part of any window.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      const dialog = page.getByRole("alertdialog");
      if (
        !(await dialog.waitFor({ state: "visible", timeout: 5_000 }).then(
          () => true,
          () => false,
        ))
      ) {
        break;
      }
      await dialog.getByRole("button", { name: /^Continue without/ }).click();
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(2_000);
    await window("project-open", async () => {
      await page.getByText("origin", { exact: true }).first().click();
      await page.waitForTimeout(options.settleMs);
    });
    await page.waitForTimeout(2_000);
    await window("idle", async () => {
      await page.waitForTimeout(options.idleMs);
    });
    await window("resync", async () => {
      relay.cut();
      await page.waitForTimeout(options.offlineMs);
      relay.restore({ expireCursor: true });
      await page.waitForTimeout(options.settleMs);
      relay.restore({ expireCursor: false });
    });
    await Promise.all(Array.from(pending));
  } finally {
    await browser.close();
    await relay.close();
  }

  const report = {
    label: options.label,
    profile: options.profile,
    measuredAt: new Date().toISOString(),
    phases: Object.fromEntries(
      Object.entries(durations).map(([name, durationMs]) => [
        name,
        summarize(samples, name, durationMs),
      ]),
    ),
  };
  mkdirSync(path.dirname(options.out), { recursive: true });
  writeFileSync(options.out, `${JSON.stringify(report, null, 2)}\n`);
  for (const [name, summary] of Object.entries(report.phases)) {
    process.stdout.write(
      `${name}: ${summary.requests} requests (${summary.batches} batches, ${summary.commandsCarried} commands), ` +
        `${summary.requestHeaderBytes} request-header bytes, ${summary.perMinute.requests}/min\n`,
    );
  }
  process.stdout.write(`report: ${options.out}\n`);
}

await main();

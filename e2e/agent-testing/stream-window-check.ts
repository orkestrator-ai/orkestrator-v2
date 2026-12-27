/**
 * The check behind `stream-window-browsers.ts`, without the browsers: a server
 * that sends one coded event-stream frame at a time, and the function a page runs
 * to ask for each only once it has read the one before.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Transform } from "node:stream";
import { constants, createBrotliCompress, createGzip, createZstdCompress } from "node:zlib";
import { seededRandom } from "./remote-bandwidth-meter";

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
export const CHECKED_CODINGS = Object.keys(CODINGS);

export interface CheckLimits {
  frames: number;
  /** A frame the page has not read this long after it was sent was held back. */
  heldMs: number;
  /** A request without an answer for this long is a broken connection, not a held frame. */
  answerMs: number;
}

export interface CheckOutcome {
  delivered: number;
  held: number;
  p50Ms: number;
  maxMs: number;
  /** Why the check could not be finished; empty when it was. */
  failure: string;
}

/** The server's requests. It keeps one stream: the last one opened. */
export function streamCheckHandler(limits: CheckLimits) {
  let stream: Transform | null = null;
  const random = seededRandom(1176);
  /** About 700 bytes that do not repeat, the size of a streamed update. */
  const filler = () =>
    Array.from({ length: 87 }, () =>
      Math.floor(random() * 0x7fffffff)
        .toString(36)
        .padStart(7, "0"),
    ).join(" ");

  return (request: IncomingMessage, response: ServerResponse) => {
    // Read by hand: `new URL` throws on some paths a stray client can send.
    const [pathname, query = ""] = (request.url ?? "/").split("?", 2);
    const parameters = new URLSearchParams(query);
    if (pathname === "/events") {
      const coding = parameters.get("coding") ?? "";
      if (!Object.hasOwn(CODINGS, coding)) {
        response.writeHead(400, { "content-type": "text/plain" }).end("Unknown coding\n");
        return;
      }
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store, no-transform",
        "content-encoding": coding,
      });
      const opened = CODINGS[coding]!();
      stream = opened;
      opened.pipe(response);
      response.once("close", () => {
        if (stream === opened) stream = null;
        opened.destroy();
      });
      opened.write(": connected\n\n");
      return;
    }
    if (pathname === "/emit") {
      stream?.write(`data: ${parameters.get("id")} ${filler()}\n\n`);
      response.writeHead(stream ? 204 : 409).end();
      return;
    }
    const offered = String(request.headers["accept-encoding"] ?? "");
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    if (pathname !== "/check") {
      response.end(`<!doctype html><title>${offered}</title>`);
      return;
    }
    const codings = CHECKED_CODINGS.filter((name) => offered.includes(name));
    response.end(`<!doctype html><meta name="viewport" content="width=device-width">
<title>Stream check</title><pre id="out">Offers: ${offered}\n</pre><script>
const lockstep = ${lockstep.toString()};
const say = (line) => (document.getElementById("out").textContent += line + "\\n");
(async () => {
  for (const coding of ${JSON.stringify(codings)}) for (const reader of ["fetch", "EventSource"]) {
    const result = await lockstep({ coding, reader, ...${JSON.stringify(limits)} });
    say(coding + ", " + reader + ": " + JSON.stringify(result));
  }
  say("Done");
})().catch((error) => say("Failed: " + error));
</script>`);
  };
}

/**
 * Runs in the page: one frame at a time, by either way a client reads a stream.
 * Every wait has an end. Self-contained, because it is sent to the page as text.
 */
export async function lockstep(
  input: CheckLimits & { coding: string; reader: string },
): Promise<CheckOutcome> {
  const { frames, heldMs, answerMs } = input;
  const url = `/events?coding=${input.coding}`;
  const waiting = new Map<string, () => void>();
  const abort = new AbortController();
  let breakOff: (reason: Error) => void = () => {};
  const broken = new Promise<never>((_resolve, reject) => (breakOff = reject));
  // Raced below, but it may also break when nothing is waiting.
  broken.catch(() => undefined);
  /** What `work` gives, unless the stream breaks or `ms` pass: then `late`, if there is one. */
  const within = async <T>(what: string, ms: number, work: Promise<T>, late?: T): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        if (late === undefined) reject(new Error(`${what}: no answer in ${ms} ms`));
        else resolve(late);
      }, ms);
    });
    try {
      return await Promise.race([work, deadline, broken]);
    } finally {
      clearTimeout(timer);
    }
  };
  let text = "";
  const read = (chunk: string) => {
    text += chunk;
    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const id = /^data: (\S+)/.exec(text.slice(0, end))?.[1];
      text = text.slice(end + 2);
      if (id) waiting.get(id)?.();
    }
  };
  const delays: number[] = [];
  let held = 0;
  let failure = "";
  let stop = () => {};
  try {
    if (input.reader === "EventSource") {
      const source = new EventSource(url);
      stop = () => source.close();
      source.onmessage = (event) => read(`data: ${event.data}\n\n`);
      source.onerror = () => breakOff(new Error("The stream failed"));
      const opened = new Promise<void>((resolve) => (source.onopen = () => resolve()));
      await within("Opening the stream", answerMs, opened);
    } else {
      const response = await within(
        "Opening the stream",
        answerMs,
        fetch(url, { signal: abort.signal }),
      );
      if (!response.ok) throw new Error(`Opening the stream: HTTP ${response.status}`);
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      stop = () => void reader.cancel().catch(() => undefined);
      void (async () => {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) throw new Error("The stream ended");
          read(value);
        }
      })().catch((error: unknown) => breakOff(new Error(`Reading the stream: ${String(error)}`)));
    }
    for (let frame = 0; frame < frames && held === 0; frame += 1) {
      const id = `${input.reader}-${frame}`;
      const startedAt = performance.now();
      const arrived = new Promise<number>((resolve) => {
        waiting.set(id, () => resolve(performance.now() - startedAt));
      });
      const sent = await within(
        "Asking for a frame",
        answerMs,
        fetch(`/emit?id=${id}`, { method: "POST", signal: abort.signal }),
      );
      if (!sent.ok) throw new Error(`Asking for a frame: HTTP ${sent.status}`);
      const delay = await within("Reading a frame", heldMs, arrived, -1);
      if (delay < 0) held += 1;
      else delays.push(delay);
      waiting.delete(id);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    stop();
    abort.abort();
  }
  delays.sort((first, second) => first - second);
  const at = (share: number) =>
    Math.round((delays[Math.ceil(share * delays.length) - 1] ?? 0) * 10) / 10;
  return { delivered: delays.length, held, p50Ms: at(0.5), maxMs: at(1), failure };
}

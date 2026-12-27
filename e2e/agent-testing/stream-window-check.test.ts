import { afterEach, describe, expect, spyOn, test } from "bun:test";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { CHECKED_CODINGS, lockstep, streamCheckHandler } from "./stream-window-check";

const LIMITS = { frames: 3, heldMs: 60, answerMs: 60 };
// A deadline a working loopback server is never near.
const PATIENT = { frames: 3, heldMs: 5_000, answerMs: 5_000 };
const realFetch = Bun.fetch;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Serves the check, and lets `lockstep` use its page-relative addresses as a page would. */
async function serve(handler: http.RequestListener = streamCheckHandler(PATIENT)) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => {
    server.closeAllConnections();
    server.close();
  });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((
    target: string,
    init?: RequestInit,
  ) => realFetch(new URL(target, origin), init)) as typeof fetch);
  cleanups.push(() => fetchSpy.mockRestore());
  return origin;
}

describe("the check's server", () => {
  test.each(["/events?coding=lzma", "/events?coding=toString", "/events", "//", "/emit?id=1"])(
    "survives %s and still answers a check",
    async (target) => {
      const origin = await serve();
      const answer = await realFetch(origin + target, { method: "POST" });
      await answer.body?.cancel();
      const expected = target.startsWith("/events") ? 400 : target === "//" ? 200 : 409;
      expect(answer.status).toBe(expected);
      const outcome = await lockstep({ coding: "gzip", reader: "fetch", ...PATIENT });
      expect(outcome).toMatchObject({ delivered: 3, held: 0, failure: "" });
    },
  );

  test("its page holds the whole check as text", async () => {
    const origin = await serve();
    const page = await (
      await realFetch(`${origin}/check`, { headers: { "accept-encoding": "gzip" } })
    ).text();
    const script = /<script>([\s\S]*)<\/script>/.exec(page)![1]!;
    expect(() => new Function(script)).not.toThrow();
    expect(script).toContain('for (const coding of ["gzip"])');
  });

  test("offers the shipped coding and the two with a longer memory", () => {
    expect(CHECKED_CODINGS).toEqual(["gzip", "br", "zstd"]);
  });
});

describe("a page's check", () => {
  /** A server whose stream opens and whose `/emit` answers, unless told otherwise. */
  const partly = (events: http.RequestListener, emit?: http.RequestListener) =>
    serve((request, response) => {
      if (request.url!.startsWith("/events")) events(request, response);
      else if (emit) emit(request, response);
      else response.writeHead(204).end();
    });
  const open: http.RequestListener = (_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(": connected\n\n");
  };
  const check = () => lockstep({ coding: "gzip", reader: "fetch", ...LIMITS });

  test("ends when the stream never opens", async () => {
    await partly(() => undefined);
    expect(await check()).toMatchObject({
      delivered: 0,
      held: 0,
      failure: "Opening the stream: no answer in 60 ms",
    });
  });

  test("ends when a frame is never sent", async () => {
    await partly(open, () => undefined);
    expect(await check()).toMatchObject({
      delivered: 0,
      held: 0,
      failure: "Asking for a frame: no answer in 60 ms",
    });
  });

  test("counts a frame that was sent and not shown as held, not as a failure", async () => {
    await partly(open);
    expect(await check()).toMatchObject({ delivered: 0, held: 1, failure: "" });
  });

  test("tells a stream that ended from a held frame", async () => {
    let stream: http.ServerResponse | undefined;
    await partly(
      (request, response) => {
        open(request, response);
        stream = response;
      },
      (_request, response) => {
        stream!.end();
        response.writeHead(204).end();
      },
    );
    const outcome = await lockstep({ coding: "gzip", reader: "fetch", ...PATIENT });
    expect(outcome.held).toBe(0);
    expect(outcome.failure).toContain("The stream ended");
  });

  test("reports a stream an EventSource could not open", async () => {
    const closed: string[] = [];
    class FailingSource {
      onerror: (() => void) | null = null;
      constructor(readonly url: string) {
        queueMicrotask(() => this.onerror?.());
      }
      close() {
        closed.push(this.url);
      }
    }
    const original = globalThis.EventSource;
    globalThis.EventSource = FailingSource as unknown as typeof EventSource;
    cleanups.push(() => (globalThis.EventSource = original));
    const outcome = await lockstep({ coding: "gzip", reader: "EventSource", ...PATIENT });
    expect(outcome).toMatchObject({ delivered: 0, held: 0, failure: "The stream failed" });
    expect(closed).toEqual(["/events?coding=gzip"]);
  });
});

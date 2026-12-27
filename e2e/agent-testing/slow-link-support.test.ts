import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { startGatewayFront } from "./gateway-front";
import { linkDelta, startCountingLink } from "./remote-bandwidth-meter";
import {
  measureStep,
  parseSelection,
  replaceFile,
  streamTimes,
  withCleanup,
} from "./slow-link-support";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("the links and runs to measure", () => {
  const known = ["fixed", "lossy", "fixed-h2"];

  test("takes known names in the order given", () => {
    expect(parseSelection("fixed-h2, fixed", "2", known)).toEqual({
      cells: ["fixed-h2", "fixed"],
      runs: 2,
    });
  });

  test.each([
    ["fixed,fixed-h3", "3", 'Unknown link "fixed-h3"'],
    ["", "3", 'Unknown link ""'],
    ["fixed,lossy,fixed", "3", 'Link "fixed" is listed twice'],
    ["fixed", "three", "not a number of runs"],
    ["fixed", "0", "not a number of runs"],
    ["fixed", "1.5", "not a number of runs"],
    ["fixed", "", "not a number of runs"],
  ])("refuses cells %p with runs %p", (cells, runs, message) => {
    expect(() => parseSelection(cells, runs, known)).toThrow(message);
  });
});

describe("cleaning up", () => {
  test("a failed cleanup stops no other and leaves the original error", async () => {
    const done: string[] = [];
    const reported: string[] = [];
    const run = withCleanup(
      async (defer) => {
        defer(() => done.push("front"));
        defer(async () => {
          done.push("browser");
          throw new Error("browser is gone");
        });
        defer(() => done.push("page"));
        throw new Error("the step failed");
      },
      (message) => reported.push(message),
    );
    await expect(run).rejects.toThrow("the step failed");
    expect(done).toEqual(["page", "browser", "front"]);
    expect(reported).toEqual(["Cleanup failed too: Error: browser is gone"]);
  });

  test("a failed cleanup is reported when nothing else failed", async () => {
    const done: string[] = [];
    const run = withCleanup(async (defer) => {
      defer(() => done.push("last"));
      defer(() => Promise.reject(new Error("still open")));
    });
    await expect(run).rejects.toThrow("Cleanup failed");
    expect(done).toEqual(["last"]);
    expect(await withCleanup(async () => "result")).toBe("result");
  });
});

describe("a replaced settings file", () => {
  const directory = async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "slow-link-support-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    return root;
  };

  test("comes back byte for byte, after a failure too", async () => {
    const file = path.join(await directory(), "settings.json");
    const original = Buffer.from([0x7b, 0x0d, 0x0a, 0xff, 0x00, 0x7d]);
    await writeFile(file, original);
    const run = withCleanup(async (defer) => {
      defer(await replaceFile(file, "{}"));
      expect(await readFile(file, "utf8")).toBe("{}");
      throw new Error("setup failed");
    });
    await expect(run).rejects.toThrow("setup failed");
    expect((await readFile(file)).equals(original)).toBe(true);
  });

  test("is removed when there was none", async () => {
    const root = await directory();
    const restore = await replaceFile(path.join(root, "claude", "settings.json"), "{}");
    expect(await readdir(path.join(root, "claude"))).toEqual(["settings.json"]);
    await restore();
    expect(await readdir(path.join(root, "claude"))).toEqual([]);
  });
});

describe("one measured step", () => {
  /** A client whose command is still being answered when the step's own work ends. */
  async function slowClient(answerAfterMs: number) {
    const answer = "x".repeat(2_000);
    const gateway = http.createServer((request, response) => {
      request.resume();
      setTimeout(() => response.end(answer), answerAfterMs);
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => {
      gateway.closeAllConnections();
      gateway.close();
    });
    const { port } = gateway.address() as AddressInfo;
    const front = await startGatewayFront(`http://127.0.0.1:${port}`);
    cleanups.push(() => front.close());
    const link = await startCountingLink(front.url);
    cleanups.push(() => link.close());
    const sent: Array<{ answered: boolean }> = [];
    /** Resolves once the front has the command, which is before it is answered. */
    const send = async () => {
      const entry = { answered: false };
      sent.push(entry);
      const before = front.requests().invoke;
      const request = http.request(
        `${link.url}/__orkestrator/invoke`,
        { method: "POST", agent: false },
        (response) => {
          response.resume();
          response.once("end", () => (entry.answered = true));
        },
      );
      request.on("error", () => undefined);
      request.end('{"command":"get_projects"}');
      while (front.requests().invoke === before) await Bun.sleep(1);
    };
    return { link, front, sent, send, answer };
  }

  test("counts a late answer's bytes in the step that asked", async () => {
    const { send, answer, ...sources } = await slowClient(100);
    const first = await measureStep(sources, async () => {
      await send();
      return { textMs: 5 };
    });
    expect(first).toMatchObject({
      times: { textMs: 5 },
      requests: { invoke: 1, events: 0, files: 0 },
      unanswered: 0,
    });
    expect(first.sent).toHaveLength(1);
    expect(linkDelta(first.before, first.after).down.invoke).toBeGreaterThan(answer.length);
    const second = await measureStep(sources, async () => ({}));
    expect(second.requests.invoke).toBe(0);
    expect(second.sent).toEqual([]);
    expect(linkDelta(second.before, second.after).downBytes).toBe(0);
  });

  test("gives up on an answer that never comes, and says so", async () => {
    const { send, answer: _answer, ...sources } = await slowClient(60_000);
    const step = await measureStep(sources, send, 50);
    expect(step.unanswered).toBe(1);
    expect(step.requests.invoke).toBe(1);
  });
});

describe("the times of a streamed answer", () => {
  /** Ten lines, one every 100 ms, each on screen 300 ms after the model wrote it. */
  const answer = (modelStartsAfterMs: number) => {
    const answeredAt = 1_200 + modelStartsAfterMs;
    return streamTimes({
      sentAt: 1_000,
      receivedAt: 1_200,
      answeredAt,
      streamedAt: answeredAt + 1_000,
      lines: 10,
      steps: Array.from({ length: 11 }, (_, line) => [answeredAt + line * 100 + 300, line]),
    });
  };

  test("a slow start shows in the first text, not in the age of the text", () => {
    const [prompt, slow] = [answer(0), answer(2_000)];
    expect(prompt).toEqual({
      sentToFirstTextMs: 500,
      reachedModelMs: 200,
      streamedForMs: 1_000,
      firstTextMs: 300,
      lastTextAfterModelMs: 300,
      changesShown: 11,
      textAgeMs: { p50: 300, p95: 300 },
      longestPauseMs: 100,
    });
    expect(slow).toEqual({ ...prompt, sentToFirstTextMs: 2_500 });
  });

  test("an answer never shown has no times", () => {
    const none = { sentAt: 0, receivedAt: 1, answeredAt: 1, streamedAt: 2, lines: 1, steps: [] };
    expect(streamTimes(none)).toMatchObject({
      sentToFirstTextMs: null,
      lastTextAfterModelMs: null,
      changesShown: 0,
      textAgeMs: { p50: null, p95: null },
    });
  });
});

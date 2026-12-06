import { afterEach, expect, test } from "bun:test";
import http from "node:http";

import {
  lastTurnMarker,
  scriptedReply,
  startScriptedModel,
  type ScriptedModel,
} from "../../scripts/efficiency/relay-transcript-bytes.js";

const models: ScriptedModel[] = [];

afterEach(() => {
  for (const model of models.splice(0)) model.stop();
});

test("each turn's scripted reply is a fixed, wrapping slice of the source", () => {
  const source = "abcdefghij";
  expect(scriptedReply(source, 1, 4)).toBe("abcd");
  expect(scriptedReply(source, 2, 4)).toBe("efgh");
  expect(scriptedReply(source, 3, 4)).toBe("ijab");
  expect(scriptedReply(source, 1, 25)).toBe("abcdefghijabcdefghijabcde");
  expect(scriptedReply(source, 2, 4)).toBe(scriptedReply(source, 2, 4));
  expect(() => scriptedReply("", 1, 4)).toThrow();
  expect(() => scriptedReply(source, 0, 4)).toThrow();
});

test("the turn is the last marker in the user messages only", () => {
  expect(
    lastTurnMarker([
      { role: "system", content: "RTX9" },
      { role: "user", content: "turn RTX1" },
      { role: "assistant", content: "RTX7" },
      { role: "user", content: [{ type: "text", text: "turn RTX2" }] },
    ]),
  ).toBe(2);
  expect(lastTurnMarker([{ role: "user", content: "no marker" }])).toBeUndefined();
  expect(lastTurnMarker(undefined)).toBeUndefined();
});

test("the loopback model streams the turn's reply and records the turn", async () => {
  const source = "The quick brown fox jumps over the lazy dog. ".repeat(40);
  const model = await startScriptedModel(source, 1_500);
  models.push(model);
  // A Node request: the test preload replaces `fetch` with happy-dom's.
  const { contentType, text: body } = await new Promise<{ contentType?: string; text: string }>(
    (resolve, reject) => {
      const outgoing = http.request(
        `${model.origin}/v1/chat/completions`,
        { method: "POST", headers: { "content-type": "application/json" } },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resolve({
              contentType: response.headers["content-type"],
              text: Buffer.concat(chunks).toString("utf8"),
            }),
          );
          response.on("error", reject);
        },
      );
      outgoing.on("error", reject);
      outgoing.end(
        JSON.stringify({ stream: true, messages: [{ role: "user", content: "turn RTX3" }] }),
      );
    },
  );
  expect(contentType).toBe("text/event-stream");
  const frames = body
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: ") && frame !== "data: [DONE]")
    .map(
      (frame) =>
        JSON.parse(frame.slice("data: ".length)) as {
          choices: Array<{ delta: { content?: string }; finish_reason: string | null }>;
        },
    );
  const text = frames.map((frame) => frame.choices[0]!.delta.content ?? "").join("");
  expect(text).toBe(scriptedReply(source, 3, 1_500));
  expect(frames.length).toBeGreaterThan(3);
  expect(frames.at(-1)!.choices[0]!.finish_reason).toBe("stop");
  expect([...model.answered()]).toEqual([3]);
});

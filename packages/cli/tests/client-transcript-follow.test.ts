import { afterEach, describe, expect, test } from "bun:test";
import {
  decodeTranscriptAfterCursor,
  encodeTranscriptAfterCursor,
  transcriptAfterDelta,
} from "@orkestrator/protocol/node/public-transcript-after";
import {
  publicErrorEnvelope,
  publicSuccessEnvelope,
  type PublicActionResponse,
} from "@orkestrator/protocol/public-api";
import type { PublicTranscriptMessage } from "@orkestrator/protocol/public-api-resources";
import {
  capabilities,
  captureIo,
  createSandbox,
  defaultResponder,
  envelope,
  startFakeGateway,
  useVirtualClock,
  type ClientSandbox,
  type FakeGateway,
} from "./support/client-harness.js";

/**
 * `session transcript --follow` with the `after` cursor (network bytes 2024):
 * it passes back each page's `afterCursor`, prints revised messages again,
 * reads an in-band reset as the whole window, and drops `after` for a backend
 * that refuses it. The polling schedule itself is pinned in
 * client-waits.test.ts ("transcript following").
 */

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const FOLLOW = ["--jsonl", "session", "transcript", "ses_eA", "--follow", "--timeout"];

function message(id: string, text = `text ${id}`): PublicTranscriptMessage {
  return { id, role: "assistant", createdAt: null, text, textTruncated: false, parts: [] };
}

function page(
  messages: PublicTranscriptMessage[],
  token: string,
  extra: Record<string, unknown> = {},
) {
  return {
    sessionId: "ses_eA",
    order: "oldest-first",
    messages,
    complete: true,
    truncated: false,
    token,
    historyEpoch: "e",
    freshness: "current",
    ...extra,
  };
}

type Input = { knownToken?: string; after?: string };

async function follow(
  respond: (input: Input, call: number) => PublicActionResponse,
  args = FOLLOW,
): Promise<{ box: ClientSandbox; gateway: FakeGateway; out: string; inputs: Input[] }> {
  const box = await createSandbox({ virtualClock: true });
  let call = 0;
  const inputs: Input[] = [];
  const gateway = await startFakeGateway((request) => {
    const { action, input } = request.body.args;
    if (action !== "session.transcript") return defaultResponder()(request);
    call += 1;
    inputs.push(input as Input);
    return envelope(respond(input as Input, call));
  });
  cleanups.push(
    () => box.cleanup(),
    () => gateway.stop(),
  );
  const dataDir = await box.publishDescriptor(gateway);
  await box.run(["connection", "add", "local", "--data-dir", dataDir, "--default", "--no-check"]);
  const result = await box.run([...args, "3s"]);
  expect(result.code).toBe(0);
  return { box, gateway, out: result.out, inputs };
}

function records(out: string) {
  return out
    .trim()
    .split("\n")
    .map(
      (line) =>
        JSON.parse(line) as {
          type?: string;
          revised?: boolean;
          message?: PublicTranscriptMessage;
        },
    )
    .filter((record) => record.type === "message" || record.type === "gap");
}

describe("transcript following with after", () => {
  test("passes back each afterCursor and prints a revised message again", async () => {
    const answers = [
      page([message("a"), message("b", "draft")], "t1", { afterCursor: "c1" }),
      page([message("b", "final"), message("c")], "t2", { afterCursor: "c2", delta: "after" }),
      page([], "t3", { afterCursor: "c3", delta: "after" }),
      { sessionId: "ses_eA", status: "unchanged", token: "t3" },
    ];
    const { out, inputs } = await follow((_input, call) =>
      publicSuccessEnvelope("session.transcript", answers[Math.min(call - 1, answers.length - 1)]),
    );
    expect(
      records(out).map((record) => [record.message?.id, record.message?.text, record.revised]),
    ).toEqual([
      ["a", "text a", undefined],
      ["b", "draft", undefined],
      ["b", "final", true],
      ["c", "text c", undefined],
    ]);
    expect(inputs.slice(0, 4).map((input) => [input.knownToken, input.after])).toEqual([
      [undefined, undefined],
      ["t1", "c1"],
      ["t2", "c2"],
      ["t3", "c3"],
    ]);
    expect(inputs.slice(4).every((input) => input.after === "c3")).toBe(true);
  });

  test("labels only revised messages in human output", async () => {
    const { out } = await follow(
      (_input, call) =>
        publicSuccessEnvelope(
          "session.transcript",
          call === 1
            ? page([message("a", "draft")], "t1", { afterCursor: "c1" })
            : page([message("a", "final"), message("b")], "t2", { delta: "after" }),
        ),
      FOLLOW.slice(1),
    );
    expect(out).toBe("[assistant] draft\n[assistant] (revised) final\n[assistant] text b\n");
  });

  test("reads an in-band reset as the whole window and flags the gap", async () => {
    const answers = [
      page([message("a"), message("b")], "t1", { afterCursor: "c1" }),
      page([message("x"), message("y")], "t2", { afterCursor: "c2", delta: "reset" }),
      page([message("x"), message("y"), message("z")], "t3", { afterCursor: "c3" }),
    ];
    const { out } = await follow((_input, call) =>
      publicSuccessEnvelope("session.transcript", answers[Math.min(call - 1, answers.length - 1)]),
    );
    expect(records(out).map((record) => record.type ?? "")).toEqual([
      "message",
      "message",
      "gap",
      "message",
      "message",
      "message",
    ]);
    expect(records(out).flatMap((record) => record.message?.id ?? [])).toEqual([
      "a",
      "b",
      "x",
      "y",
      "z",
    ]);
  });

  test("a truncated delta is flagged as a gap", async () => {
    const answers = [
      page([message("a")], "t1", { afterCursor: "c1" }),
      page([message("z")], "t2", {
        afterCursor: "c2",
        delta: "after",
        truncated: true,
        truncation: { reason: "count", omittedMessages: 40 },
      }),
    ];
    const { out } = await follow((_input, call) =>
      publicSuccessEnvelope("session.transcript", answers[Math.min(call - 1, answers.length - 1)]),
    );
    expect(records(out).map((record) => record.type)).toEqual(["message", "gap", "message"]);
  });

  test("drops after for a backend that refuses it and reads the window", async () => {
    // A leaf behind --node that predates `after` rejects the unknown key.
    const { out, inputs } = await follow((input, call) => {
      if (input.after !== undefined) {
        return publicErrorEnvelope("session.transcript", {
          code: "invalid-input",
          message: "unknown key after",
        });
      }
      return publicSuccessEnvelope(
        "session.transcript",
        call === 1
          ? page([message("a")], "t1", { afterCursor: "c1" })
          : page([message("a"), message("b")], "t2"),
      );
    });
    expect(records(out).flatMap((record) => record.message?.id ?? [])).toEqual(["a", "b"]);
    expect(inputs[1]?.after).toBe("c1");
    // The refused read is retried at once without after, and after never again.
    expect(inputs[2]).toMatchObject({ knownToken: "t1" });
    expect(inputs[2]?.after).toBeUndefined();
    expect(inputs.slice(2).every((input) => input.after === undefined)).toBe(true);
  });

  test("a backend that issues no afterCursor is read by the window, as before", async () => {
    const answers = [
      page([message("a")], "t1"),
      page([message("a", "edited"), message("b")], "t2"),
    ];
    const { out, inputs } = await follow((_input, call) =>
      publicSuccessEnvelope("session.transcript", answers[Math.min(call - 1, answers.length - 1)]),
    );
    expect(inputs.every((input) => input.after === undefined)).toBe(true);
    expect(
      records(out).map((record) => [record.message?.id, record.message?.text, record.revised]),
    ).toEqual([
      ["a", "text a", undefined],
      ["a", "edited", true],
      ["b", "text b", undefined],
    ]);
  });

  /*
   * The scenario of "a busy-session follow stays within the polling budget"
   * (client-waits.test.ts, public-cli.md "Following without an event
   * stream"), against a backend that answers `after` with the real cursor
   * helpers: one 1 KiB message every 400 ms for 30 s, then 30 s idle.
   */
  test("a busy-session follow with after transfers about its new content", async () => {
    const box = await createSandbox();
    cleanups.push(() => box.cleanup());
    const io = captureIo(box.env, box.root);
    useVirtualClock(io);
    const start = io.now();
    const BUSY_MESSAGES = 75;
    const SPACING_MS = 400;
    const writtenAt = (index: number) => start + SPACING_MS * (index + 1);
    const text = "x".repeat(1024);
    const reads: Array<{ at: number; request: number; response: number; unchanged: boolean }> = [];
    const gateway = await startFakeGateway((request) => {
      const { action, input } = request.body.args;
      if (action === "capabilities") {
        return envelope(
          publicSuccessEnvelope(
            "capabilities",
            capabilities({
              features: {
                ...capabilities().features,
                transcriptKnownToken: true,
                transcriptAfterCursor: true,
              },
            }),
          ),
        );
      }
      if (action !== "session.transcript") return defaultResponder()(request);
      const now = io.now();
      let written = 0;
      while (written < BUSY_MESSAGES && writtenAt(written) <= now) written += 1;
      const token = `t${written}`;
      const window = Array.from({ length: written }, (_, index) => ({
        ...message(`m${index}`),
        text,
      })).slice(-100);
      const { knownToken, after } = input as Input;
      const known = knownToken === token;
      const cursor = after ? decodeTranscriptAfterCursor(after) : undefined;
      const delta = cursor ? transcriptAfterDelta(cursor, "ses_eA", "e", window) : undefined;
      const afterCursor = encodeTranscriptAfterCursor("ses_eA", "e", window);
      const result = known
        ? { sessionId: "ses_eA", status: "unchanged", token }
        : delta?.kind === "after"
          ? page(delta.messages, token, { afterCursor, delta: "after", complete: false })
          : page(window, token, {
              ...(afterCursor ? { afterCursor } : {}),
              ...(delta ? { delta: "reset" } : {}),
            });
      const response = publicSuccessEnvelope("session.transcript", result);
      reads.push({
        at: now - start,
        request: JSON.stringify(request.body).length,
        response: JSON.stringify(response).length,
        unchanged: known,
      });
      return envelope(response);
    });
    cleanups.push(() => gateway.stop());
    const dataDir = await box.publishDescriptor(gateway);
    const added = await box.run([
      "connection",
      "add",
      "local",
      "--data-dir",
      dataDir,
      "--default",
      "--no-check",
    ]);
    expect(added.code).toBe(0);

    const result = await box.run([...FOLLOW, "60s"], io);
    expect(result.code).toBe(0);
    expect(records(result.out).map((record) => record.message?.id)).toEqual(
      Array.from({ length: BUSY_MESSAGES }, (_, index) => `m${index}`),
    );

    const busy = reads.filter((read) => read.at <= SPACING_MS * BUSY_MESSAGES);
    const idle = reads.filter((read) => read.at > SPACING_MS * BUSY_MESSAGES + 2_000);
    const newContent = BUSY_MESSAGES * JSON.stringify({ ...message("m00"), text }).length;
    const measured = {
      reads: reads.length,
      busyReads: busy.length,
      busyResponseBytes: busy.reduce((sum, read) => sum + read.response, 0),
      busyRequestBytes: busy.reduce((sum, read) => sum + read.request, 0),
      idleReads: idle.length,
      idleBytes: idle.reduce((sum, read) => sum + read.request + read.response, 0),
      totalBytes: reads.reduce((sum, read) => sum + read.request + read.response, 0),
    };
    // The schedule is the window follow's (client-waits.test.ts); only the
    // bytes change. Figures recorded in public-cli.md.
    expect(measured).toMatchObject({ reads: 34, busyReads: 18, idleReads: 15 });
    // Each message travels once, so the whole minute, both directions,
    // costs under twice the new content (the window follow: about 8x).
    expect(measured.totalBytes).toBeLessThan(2 * newContent);
    expect(measured.busyResponseBytes).toBeLessThan(newContent + busy.length * 1_000);
    expect(idle.every((read) => read.unchanged)).toBe(true);
    expect(measured.idleBytes).toBeLessThan(idle.length * 1_000);
  });
});

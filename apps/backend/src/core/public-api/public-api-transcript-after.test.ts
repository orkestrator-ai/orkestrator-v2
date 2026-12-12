import { afterEach, describe, expect, jest, test } from "bun:test";
import type {
  PublicTranscriptPage,
  PublicTranscriptUnchanged,
} from "@orkestrator/protocol/public-api-resources";
import { cleanupSessionHarnesses, setup } from "./test-provider.js";

/**
 * `session.transcript` with `after` (network bytes 2024): a follower that
 * passes back a page's `afterCursor` gets only what is new or revised, and a
 * cursor that no longer lines up is answered in band with the whole page.
 * Real storage and the real native-agent read; a controlled provider.
 */

jest.setTimeout(60_000);
afterEach(cleanupSessionHarnesses);

type Row = { id: string; role: string; content: string; createdAt: string; parts: unknown[] };

function row(index: number, content = `message ${index}`): Row {
  return {
    id: `m-${index}`,
    role: index % 2 === 0 ? "user" : "assistant",
    content,
    createdAt: new Date(1_000 * index).toISOString(),
    parts: [],
  };
}

async function started(prompt = "hello") {
  const context = await setup();
  const session = await context.harness.call<{ sessionId: string }>(
    "session.start",
    { environmentId: "env-1", agent: "claude", prompt },
    { requestId: `after-${prompt}` },
  );
  if (!session.ok) throw new Error(session.error.message);
  return { ...context, sessionId: session.result.sessionId };
}

describe("session.transcript after", () => {
  test("answers only the messages that are new or revised since the cursor", async () => {
    const { harness, stub, sessionId } = await started();
    const capabilities = await harness.call<{ features: { transcriptAfterCursor?: boolean } }>(
      "capabilities",
      {},
    );
    expect(capabilities.ok && capabilities.result.features.transcriptAfterCursor).toBe(true);
    stub.messages.push(row(0), row(1), row(2));

    const first = await harness.call<PublicTranscriptPage>("session.transcript", { sessionId });
    if (!first.ok) throw new Error(`${first.error.code}: ${first.error.message}`);
    expect(first.result.messages.map((message) => message.id)).toEqual(["m-0", "m-1", "m-2"]);
    expect(first.result.delta).toBeUndefined();
    const cursor = first.result.afterCursor!;
    expect(cursor).toEqual(expect.any(String));
    // The cursor is digests, never content.
    expect(cursor.length).toBeLessThanOrEqual(512);
    expect(Buffer.from(cursor.slice(4), "base64url").toString("latin1")).not.toContain("message");

    // m-1 is revised and m-3 arrives.
    (stub.messages[1] as Row).content = "message 1, finished";
    stub.messages.push(row(3));
    const moved = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      knownToken: first.result.token,
      after: cursor,
    });
    if (!moved.ok) throw new Error(`${moved.error.code}: ${moved.error.message}`);
    expect(moved.result.delta).toBe("after");
    expect(moved.result.messages.map((message) => [message.id, message.text])).toEqual([
      ["m-1", "message 1, finished"],
      ["m-3", "message 3"],
    ]);
    expect(moved.result.olderCursor).toBeUndefined();
    expect(moved.result.truncated).toBe(false);

    // Nothing moved: the held token answers unchanged; without it, an empty delta.
    const same = await harness.call<PublicTranscriptUnchanged>("session.transcript", {
      sessionId,
      knownToken: moved.result.token,
      after: moved.result.afterCursor,
    });
    expect(same.ok && same.result.status).toBe("unchanged");
    const empty = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      after: moved.result.afterCursor,
    });
    expect(empty.ok && empty.result.delta).toBe("after");
    expect(empty.ok && empty.result.messages).toEqual([]);
  });

  test("a cursor that no longer lines up answers in band with the whole newest page", async () => {
    const { harness, stub, sessionId } = await started();
    stub.messages.push(row(0), row(1));
    const first = await harness.call<PublicTranscriptPage>("session.transcript", { sessionId });
    if (!first.ok) throw new Error(`${first.error.code}: ${first.error.message}`);

    // The held newest message has left the 100-message live window.
    for (let index = 2; index < 110; index += 1) stub.messages.push(row(index));
    const reset = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 100,
      after: first.result.afterCursor,
    });
    if (!reset.ok) throw new Error(`${reset.error.code}: ${reset.error.message}`);
    expect(reset.result.delta).toBe("reset");
    expect(reset.result.messages).toHaveLength(100);
    expect(reset.result.messages.at(-1)?.id).toBe("m-109");
    expect(reset.result.afterCursor).toEqual(expect.any(String));

    // A cursor from another session is not this session's history.
    const other = await started("other");
    other.stub.messages.push(row(0), row(1));
    const foreign = await other.harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId: other.sessionId,
      after: first.result.afterCursor,
    });
    expect(foreign.ok && foreign.result.delta).toBe("reset");
    expect(foreign.ok && foreign.result.messages.map((message) => message.id)).toEqual([
      "m-0",
      "m-1",
    ]);
  });

  test("after is refused with before and when it is not a cursor", async () => {
    const { harness, stub, sessionId } = await started();
    stub.messages.push(row(0), row(1), row(2));
    const page = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 1,
    });
    if (!page.ok) throw new Error(`${page.error.code}: ${page.error.message}`);
    const withBefore = await harness.call("session.transcript", {
      sessionId,
      before: page.result.olderCursor,
      after: page.result.afterCursor,
    });
    expect(!withBefore.ok && withBefore.error.code).toBe("invalid-input");
    for (const after of ["not-a-cursor", "ta1.!!", `ta1.${"A".repeat(400)}`]) {
      const malformed = await harness.call("session.transcript", { sessionId, after });
      expect(!malformed.ok && malformed.error.code).toBe("invalid-input");
    }
    // An older window page anchors no follower.
    const older = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      before: page.result.olderCursor,
    });
    expect(older.ok && older.result.afterCursor).toBeUndefined();
  });

  test("a follow over a growing transcript transfers under twice the new content", async () => {
    const { harness, stub, sessionId } = await started();
    stub.messages.push(row(0, "x".repeat(1024)));
    const first = await harness.call<PublicTranscriptPage>("session.transcript", {
      sessionId,
      limit: 100,
    });
    if (!first.ok) throw new Error(`${first.error.code}: ${first.error.message}`);
    let token = first.result.token;
    let cursor = first.result.afterCursor;
    let transferred = 0;
    let newContent = 0;
    let windowBytes = 0;
    for (let round = 1; round <= 30; round += 1) {
      // Three 1 KiB messages per poll, and the previous assistant reply grows.
      const last = stub.messages.at(-1) as Row;
      last.content += "y".repeat(256);
      const added = [0, 1, 2].map((offset) => row(round * 3 + offset, "z".repeat(1024)));
      stub.messages.push(...added);
      newContent += 256 + added.reduce((sum, message) => sum + message.content.length, 0);
      const input = { sessionId, limit: 100, knownToken: token, after: cursor };
      const answer = await harness.call<PublicTranscriptPage>("session.transcript", input);
      if (!answer.ok) throw new Error(`${answer.error.code}: ${answer.error.message}`);
      expect(answer.result.delta).toBe("after");
      expect(answer.result.messages.map((message) => message.id)).toEqual([
        last.id,
        ...added.map((message) => message.id),
      ]);
      transferred += JSON.stringify(input).length + JSON.stringify(answer.result).length;
      token = answer.result.token;
      cursor = answer.result.afterCursor;
      // What the window read it replaces would have sent.
      const window = await harness.call<PublicTranscriptPage>("session.transcript", {
        sessionId,
        limit: 100,
      });
      windowBytes += window.ok ? JSON.stringify(window.result).length : 0;
    }
    expect(transferred).toBeLessThan(2 * newContent);
    expect(transferred * 10).toBeLessThan(windowBytes);
  });
});

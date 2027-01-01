import { describe, expect, test } from "bun:test";
import { nativeAsyncQuestionRequestId } from "@orkestrator/protocol/native-agent";
import {
  queuedByPerson,
  queuedFromClient,
  queuedOwnWords,
  queuedSentMessage,
} from "./queue-sender.js";

const malformed = [null, undefined, "text", 3, ["array"]];

describe("who sent a queued message", () => {
  test("only a person's own message, card or page note counts as theirs", () => {
    expect(queuedByPerson({ fromPerson: true })).toBe(true);
    for (const kind of ["web-annotation", "rich-interaction"])
      expect(queuedByPerson({ origin: { kind } })).toBe(true);
    expect(queuedByPerson({ origin: { kind: "goal" } })).toBe(false);
    expect(queuedByPerson({ text: "From a schedule" })).toBe(false);
    expect(queuedByPerson({ fromPerson: false, origin: { kind: "web-annotation" } })).toBe(false);
    for (const message of malformed) expect(queuedByPerson(message)).toBe(false);
  });

  test("only what a person typed is their own words", () => {
    const typed = { id: "m1", text: "Merge PR #7", fromPerson: true };
    expect(queuedOwnWords(typed)).toBe(true);
    const question = nativeAsyncQuestionRequestId("item");
    for (const message of [
      { ...typed, fromPerson: undefined },
      { ...typed, fromPerson: false },
      { ...typed, origin: { kind: "web-annotation" } },
      { ...typed, origin: null },
      { ...typed, asyncQuestionSelections: [] },
      { ...typed, id: question },
      { ...typed, requestId: question },
      ...malformed,
    ])
      expect(queuedOwnWords(message)).toBe(false);
  });

  test("a message is read as it was sent, under each id it can be delivered by", () => {
    const typed = { id: "m1", requestId: "r1", text: "Merge PR #7", fromPerson: true };
    const sent = {
      environmentId: "env",
      requestIds: ["r1", "m1"],
      text: "Merge PR #7",
      attachments: false,
      sentAt: 5,
    };
    expect(queuedSentMessage("env", typed, 5)).toEqual(sent);
    expect(queuedSentMessage("env", { ...typed, attachments: [{}] }, 5)).toEqual({
      ...sent,
      attachments: true,
    });
    expect(queuedSentMessage("env", { ...typed, requestId: "m1" }, 5)?.requestIds).toEqual(["m1"]);
    for (const message of [
      { ...typed, fromPerson: false },
      { ...typed, text: undefined },
      { text: "Merge PR #7", fromPerson: true },
      ...malformed,
    ])
      expect(queuedSentMessage("env", message, 5)).toBeUndefined();
  });

  test("a message the app queued is a person's unless it says otherwise", () => {
    expect(queuedFromClient({ id: "m1" })).toEqual({ id: "m1", fromPerson: true });
    expect(queuedFromClient({ id: "m1", fromPerson: false })).toEqual({
      id: "m1",
      fromPerson: false,
    });
    for (const message of malformed) expect(queuedFromClient(message)).toBe(message);
  });
});

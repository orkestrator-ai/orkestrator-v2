import { describe, expect, test } from "bun:test";
import { queuedByPerson, queuedFromClient } from "./queue-sender.js";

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

  test("a message the app queued is a person's unless it says otherwise", () => {
    expect(queuedFromClient({ id: "m1" })).toEqual({ id: "m1", fromPerson: true });
    expect(queuedFromClient({ id: "m1", fromPerson: false })).toEqual({
      id: "m1",
      fromPerson: false,
    });
    for (const message of malformed) expect(queuedFromClient(message)).toBe(message);
  });
});

import { describe, expect, test } from "bun:test";
import {
  parseTicketSyncItem,
  parseTicketSyncOp,
  TICKET_SYNC_LIMITS,
  ticketSyncConflictComment,
  ticketUpdatedAt,
} from "./ticket-sync.js";

const prMergeDoneUrl = "https://github.com/acme/repo/pull/1";
const ticket = {
  title: "Ticket",
  status: "done",
  comments: [],
  createdAt: "2026-11-07T00:00:00Z",
  description: "",
  acceptanceCriteria: "",
};
const snapshot = { ...ticket, id: "ticket-1", seq: 1, revs: { status: 1 } };

test("priority is its own field and never invented for an older peer", () => {
  expect(parseTicketSyncItem(snapshot)).not.toHaveProperty("priority");
  expect(parseTicketSyncItem({ ...snapshot, priority: "low" })).toMatchObject({ priority: "low" });
  expect(parseTicketSyncItem({ ...snapshot, revs: { priority: 4 } })).toMatchObject({
    revs: { priority: 4 },
  });
  expect(() => parseTicketSyncItem({ ...snapshot, priority: "urgent" })).toThrow("priority");
  expect(
    parseTicketSyncOp({ kind: "create", ticket: { ...ticket, priority: "critical" } }),
  ).toMatchObject({ ticket: { priority: "critical" } });
  expect(parseTicketSyncOp({ kind: "set-priority", value: "high", baseRev: 2 })).toEqual({
    kind: "set-priority",
    value: "high",
    baseRev: 2,
  });
  expect(() => parseTicketSyncOp({ kind: "set-priority", value: "urgent", baseRev: 0 })).toThrow();
  // Content no longer carries priority, so a content change cannot move it.
  expect(
    parseTicketSyncOp({ kind: "set-content", value: { ...ticket, priority: "low" }, baseRev: 0 }),
  ).not.toHaveProperty("value.priority");
});

test("a snapshot carries only a number a board gave", () => {
  expect(parseTicketSyncItem({ ...snapshot, ticketNumber: "ork2-1290" })).toMatchObject({
    ticketNumber: "ork2-1290",
  });
  // Every counter a board can reach, up to the last safe integer.
  for (const ticketNumber of ["ork-1000000000000000", `ork-${Number.MAX_SAFE_INTEGER}`]) {
    expect(parseTicketSyncItem({ ...snapshot, ticketNumber })).toMatchObject({ ticketNumber });
  }
  // Anything else is dropped, never refused: the ticket itself still syncs.
  const unsafe = "ork-9007199254740992";
  for (const ticketNumber of [
    undefined,
    7,
    "",
    "temp-kxqmbz",
    "ork-0",
    "ork-1 x",
    "Ork-1",
    unsafe,
  ]) {
    expect(parseTicketSyncItem({ ...snapshot, ticketNumber })).not.toHaveProperty("ticketNumber");
  }
});

test("a priority conflict comment names the kept and the lost priority", () => {
  const comment = ticketSyncConflictComment({
    at: "2026-11-07T00:00:00Z",
    ticketId: "ticket-1",
    projectId: "project-1",
    fromNodeId: "leaf",
    fromNodeName: "Laptop",
    field: "priority",
    reason: "stale-revision",
    value: "Critical",
    boardValue: "high",
  });
  expect(comment).toContain("changed the priority");
  expect(comment).toContain("High, was kept");
  expect(comment).toContain("Laptop's priority was: Critical");
  expect(comment).not.toContain("description");
});

describe("merge identity travels with status", () => {
  test("preserves the marker in snapshots, creation and status operations", () => {
    expect(parseTicketSyncItem({ ...snapshot, prMergeDoneUrl })).toMatchObject({
      status: "done",
      prMergeDoneUrl,
    });
    expect(
      parseTicketSyncOp({ kind: "create", ticket: { ...ticket, prMergeDoneUrl } }),
    ).toMatchObject({ ticket: { prMergeDoneUrl } });
    // User reopening retains the identity of the merge already applied.
    expect(
      parseTicketSyncOp({ kind: "set-status", value: "review", baseRev: 1, prMergeDoneUrl }),
    ).toEqual({ kind: "set-status", value: "review", baseRev: 1, prMergeDoneUrl });
  });

  test("accepts older peers that omit the optional marker", () => {
    expect(parseTicketSyncItem(snapshot)).not.toHaveProperty("prMergeDoneUrl");
    expect(parseTicketSyncOp({ kind: "create", ticket })).not.toHaveProperty(
      "ticket.prMergeDoneUrl",
    );
    expect(parseTicketSyncOp({ kind: "set-status", value: "done", baseRev: 0 })).toEqual({
      kind: "set-status",
      value: "done",
      baseRev: 0,
    });
  });

  for (const marker of [null, 5, "", "x".repeat(4001)]) {
    test(`rejects an invalid merge marker (${typeof marker}, ${String(marker).length} characters)`, () => {
      expect(() => parseTicketSyncItem({ ...snapshot, prMergeDoneUrl: marker })).toThrow(
        "Invalid ticket merge closure URL",
      );
      expect(() =>
        parseTicketSyncOp({ kind: "create", ticket: { ...ticket, prMergeDoneUrl: marker } }),
      ).toThrow("Invalid ticket merge closure URL");
      expect(() =>
        parseTicketSyncOp({
          kind: "set-status",
          value: "done",
          baseRev: 0,
          prMergeDoneUrl: marker,
        }),
      ).toThrow("Invalid ticket merge closure URL");
    });
  }
});

describe("image references (#2027)", () => {
  const image = {
    id: "0f5c2a52-1d1e-4a0b-9d8a-3b8f0c7d6e5f",
    filename: "screen.png",
    createdAt: "2026-11-09T00:00:00.000Z",
    nodeId: "bk_command",
  };

  test("travel on snapshots, creations and their own operations", () => {
    expect(parseTicketSyncItem({ ...snapshot, images: [image] })).toMatchObject({
      images: [image],
    });
    expect(parseTicketSyncOp({ kind: "create", ticket: { ...ticket, images: [image] } })).toEqual(
      expect.objectContaining({ ticket: expect.objectContaining({ images: [image] }) }),
    );
    expect(parseTicketSyncOp({ kind: "add-image", image })).toEqual({ kind: "add-image", image });
    expect(parseTicketSyncOp({ kind: "delete-image", imageId: image.id })).toEqual({
      kind: "delete-image",
      imageId: image.id,
    });
  });

  test("are absent from an older peer's snapshot, so the receiver keeps its own", () => {
    expect(parseTicketSyncItem(snapshot)).not.toHaveProperty("images");
  });

  for (const bad of [
    { ...image, id: "../escape" },
    { ...image, filename: 5 },
    { ...image, nodeId: "" },
  ]) {
    test(`refuses an unreadable image (${JSON.stringify(bad).slice(0, 40)})`, () => {
      expect(() => parseTicketSyncItem({ ...snapshot, images: [bad] })).toThrow(
        "Invalid ticket image",
      );
      expect(() => parseTicketSyncOp({ kind: "add-image", image: bad })).toThrow(
        "Invalid ticket image",
      );
    });
  }

  test("refuses more references than one ticket may carry", () => {
    const many = Array.from({ length: TICKET_SYNC_LIMITS.maxImageRefs + 1 }, (_, index) => ({
      ...image,
      id: `image-${index}`,
    }));
    expect(() => parseTicketSyncItem({ ...snapshot, images: many })).toThrow(
      "Invalid ticket images",
    );
  });
});

describe("last-updated time", () => {
  const updatedAt = "2026-11-08T09:30:00.000Z";

  test("travels on snapshots and creations", () => {
    expect(parseTicketSyncItem({ ...snapshot, updatedAt })).toMatchObject({ updatedAt });
    expect(parseTicketSyncOp({ kind: "create", ticket: { ...ticket, updatedAt } })).toMatchObject({
      ticket: { updatedAt },
    });
  });

  test("is absent from an older peer's snapshot, and an unreadable one is dropped", () => {
    expect(parseTicketSyncItem(snapshot)).not.toHaveProperty("updatedAt");
    expect(parseTicketSyncOp({ kind: "create", ticket })).not.toHaveProperty("ticket.updatedAt");
    for (const bad of ["not a date", "", 42, "9".repeat(65)]) {
      expect(parseTicketSyncItem({ ...snapshot, updatedAt: bad })).not.toHaveProperty("updatedAt");
    }
  });

  test("falls back to the creation time when missing or unreadable", () => {
    expect(ticketUpdatedAt({ createdAt: ticket.createdAt, updatedAt })).toBe(updatedAt);
    expect(ticketUpdatedAt({ createdAt: ticket.createdAt })).toBe(ticket.createdAt);
    expect(ticketUpdatedAt({ createdAt: ticket.createdAt, updatedAt: "garbage" })).toBe(
      ticket.createdAt,
    );
    expect(ticketUpdatedAt({ createdAt: ticket.createdAt, updatedAt: null })).toBe(
      ticket.createdAt,
    );
  });
});

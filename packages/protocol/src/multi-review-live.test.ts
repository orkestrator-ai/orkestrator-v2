import { describe, expect, test } from "bun:test";
import {
  applyMultiReviewLive,
  extractMultiReviewLive,
  omitMultiReviewLive,
} from "./multi-review-live";

const snapshot = {
  id: "w1",
  phase: "reviewing",
  updatedAt: "t1",
  backendRevision: 2,
  reviewers: [
    { id: "r1", status: "running", progressAt: "t1", tokenCount: 5, report: { body: "x" } },
    { id: "r2", status: "pending" },
  ],
  reviewSession: { sessionKey: "s", tokenCount: 7, activity: { label: "a" } },
};

describe("multi review live fields", () => {
  test("extract, omit and apply round-trip a snapshot", () => {
    const live = extractMultiReviewLive(snapshot)!;
    expect(live.fields).toEqual({ updatedAt: "t1", backendRevision: 2 });
    expect(live.reviewers).toEqual([
      ["r1", { progressAt: "t1", tokenCount: 5 }],
      ["r2", {}],
    ]);
    expect(live.objects).toEqual({
      reviewSession: { tokenCount: 7, activity: { label: "a" } },
      preparationSession: null,
      addressFindingsSession: null,
      activeRequest: null,
    });
    const control = omitMultiReviewLive(snapshot);
    expect(control).not.toHaveProperty("updatedAt");
    expect(control.reviewers[0] as unknown).toEqual({
      id: "r1",
      status: "running",
      report: { body: "x" },
    });
    expect(control.reviewSession as unknown).toEqual({ sessionKey: "s" });
    expect(applyMultiReviewLive(control, live)).toEqual(snapshot);
  });

  test("a patch for other reviewers or objects does not apply", () => {
    const live = extractMultiReviewLive(snapshot)!;
    expect(applyMultiReviewLive(snapshot, { ...live, reviewers: [live.reviewers[1]!] })).toBe(null);
    expect(
      applyMultiReviewLive(snapshot, {
        ...live,
        objects: { ...live.objects, activeRequest: { progressAt: "t" } },
      }),
    ).toBe(null);
    expect(
      applyMultiReviewLive(snapshot, {
        ...live,
        objects: { ...live.objects, reviewSession: null },
      }),
    ).toBe(null);
  });

  test("a snapshot with duplicate reviewer ids cannot be split", () => {
    expect(
      extractMultiReviewLive({ ...snapshot, reviewers: [{ id: "r1" }, { id: "r1" }] }),
    ).toBeNull();
  });
});

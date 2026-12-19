import { expect, test } from "bun:test";
import { MailDraftFocus } from "./mail-draft-focus.js";

test("each editor only releases its own hold, even with reordered reports", () => {
  const focus = new MailDraftFocus();
  focus.report("one", 1, "tab-a");
  expect(focus.holds("tab-b")).toBe(false);
  focus.report("two", 1, "tab-a");
  focus.report("one", 3, null);
  focus.report("one", 2, "tab-a");
  expect(focus.holds("tab-a")).toBe(true);
  focus.report("two", 3, "tab-b");
  focus.report("two", 2, null);
  expect(focus.holds("tab-a")).toBe(false);
  expect(focus.holds("tab-b")).toBe(true);
});

test("renewals extend a hold, but a lost editor never strands mail", () => {
  let now = 0;
  const focus = new MailDraftFocus(() => now);
  focus.report("editor", 1, "tab");
  now += 8_000;
  focus.report("editor", 2, "tab");
  now += 8_000;
  expect(focus.holds("tab")).toBe(true);
  now += 4_000;
  expect(focus.holds("tab")).toBe(false);
});

test("a renewal delayed past its release and the hold's expiry cannot restore the hold", () => {
  let now = 0;
  const focus = new MailDraftFocus(() => now);
  focus.report("a", 3, null);
  now = 12_001;
  // Another editor's report used to prune A's release record here.
  focus.report("b", 1, "other-tab");
  focus.report("a", 2, "tab");
  expect(focus.holds("tab")).toBe(false);
  // A genuinely new focus, from the same editor or a new one, still holds.
  focus.report("a", 4, "tab");
  expect(focus.holds("tab")).toBe(true);
  focus.report("a", 5, null);
  focus.report("c", 1, "tab");
  expect(focus.holds("tab")).toBe(true);
});

test("ordering is forgotten only long after any renewal could still be in flight", () => {
  let now = 0;
  const focus = new MailDraftFocus(() => now);
  focus.report("a", 3, null);
  now = 9 * 60_000;
  focus.report("b", 1, null);
  focus.report("a", 2, "tab");
  expect(focus.holds("tab")).toBe(false);
  now = 11 * 60_000;
  focus.report("b", 2, null);
  focus.report("a", 2, "tab");
  expect(focus.holds("tab")).toBe(true);
});

test("malformed reports are refused without disturbing existing holds", () => {
  const focus = new MailDraftFocus();
  focus.report("editor", 1, "tab");
  for (const [editorId, sequence, draftKey] of [
    ["", 2, "tab"],
    ["x".repeat(129), 2, "tab"],
    ["editor", 0, "tab"],
    ["editor", -1, null],
    ["editor", 1.5, "tab"],
    ["editor", Number.MAX_SAFE_INTEGER + 1, "tab"],
    ["editor", 2, ""],
    ["editor", 2, "k".repeat(4097)],
  ] as const) {
    expect(() => focus.report(editorId, sequence, draftKey)).toThrow(
      "Invalid composer focus report",
    );
  }
  expect(focus.holds("tab")).toBe(true);
  focus.report("x".repeat(128), 1, "k".repeat(4096));
  expect(focus.holds("k".repeat(4096))).toBe(true);
});

test("the 257th live editor evicts the oldest hold, never a newer one", () => {
  let now = 0;
  const focus = new MailDraftFocus(() => now);
  for (let index = 0; index < 256; index++) {
    focus.report(`editor-${index}`, 1, `tab-${index}`);
    now += 1;
  }
  expect(focus.holds("tab-0")).toBe(true);
  expect(focus.holds("tab-255")).toBe(true);
  focus.report("editor-256", 1, "tab-256");
  expect(focus.holds("tab-0")).toBe(false);
  expect(focus.holds("tab-1")).toBe(true);
  expect(focus.holds("tab-256")).toBe(true);
  // The evicted editor's ordering survives, so its stale report stays stale.
  focus.report("editor-0", 1, "tab-0");
  expect(focus.holds("tab-0")).toBe(false);
});

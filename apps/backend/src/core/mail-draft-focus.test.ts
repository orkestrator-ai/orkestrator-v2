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

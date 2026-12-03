import { describe, expect, test } from "bun:test";
import {
  codexModeration,
  MAX_MODERATION_LABEL_LENGTH,
  moderationNoticeText,
} from "./moderation.js";

describe("codexModeration", () => {
  test("hide keeps the replacement kind and block the reason", () => {
    expect(
      codexModeration({
        moderated: true,
        display: { mode: "hide", version: 1, replacement: { kind: "wellbeingPromptHelpline" } },
      }),
    ).toEqual({ mode: "hide", replacement: "wellbeingPromptHelpline" });
    expect(
      codexModeration({
        display: { mode: "block", version: 1, reason: { kind: "protection", protectionType: "x" } },
      }),
    ).toEqual({ mode: "block", reason: "protection:x" });
    expect(
      codexModeration({
        display: { mode: "block", reason: { kind: "cyber", trustedAccess: true } },
      }),
    ).toEqual({ mode: "block", reason: "cyber" });
    // A rollout may spell the reason's fields in snake case.
    expect(
      codexModeration({
        display: { mode: "block", reason: { kind: "protection", protection_type: "y" } },
      }),
    ).toEqual({ mode: "block", reason: "protection:y" });
    expect(codexModeration({ display: { mode: "block" } })).toEqual({ mode: "block" });
  });

  test("show, a missing display and unknown modes are not moderation", () => {
    for (const moderation of [
      null,
      undefined,
      "hide",
      { moderated: true, display: null },
      { display: { mode: "show", version: 1, annotation: { kind: "wellbeingHelpline" } } },
      { display: { mode: "blur" } },
    ]) {
      expect(codexModeration(moderation)).toBeUndefined();
    }
  });

  test("labels are bounded and single-line", () => {
    const moderation = codexModeration({
      display: { mode: "block", reason: { kind: `a\nb${"c".repeat(500)}` } },
    });
    expect(moderation?.reason?.length).toBe(MAX_MODERATION_LABEL_LENGTH);
    expect(moderation?.reason).not.toContain("\n");
  });

  test("the notice names what the provider did", () => {
    expect(moderationNoticeText({ mode: "hide" })).toBe("This reply was hidden by the provider.");
    expect(moderationNoticeText({ mode: "block", reason: "cyber" })).toBe(
      "This reply was blocked by the provider.",
    );
  });
});

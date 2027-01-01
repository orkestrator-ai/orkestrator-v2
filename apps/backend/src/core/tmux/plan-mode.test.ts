import { describe, expect, test } from "bun:test";
import type { Environment } from "../models.js";
import { tmuxTabPreventsPlanMode } from "./plan-mode.js";

/** The rule for a tab whose layout cannot be read, so nobody knows who opened it. */
function unreadable(interactionMode?: Environment["interactionMode"]) {
  return tmuxTabPreventsPlanMode(
    {
      getEnvironment: async () => ({ id: "env-1", interactionMode }) as Environment,
      getPaneLayout: async () => {
        throw new Error("layout is unreadable");
      },
    },
    "env-1",
    "tab-1",
  );
}

describe("tmuxTabPreventsPlanMode", () => {
  test("a layout that cannot be read starts the tab as one nobody is watching", async () => {
    expect(await unreadable()).toBe(true);
    expect(await unreadable("task")).toBe(true);
    expect(await unreadable("interactive")).toBe(false);
  });
});

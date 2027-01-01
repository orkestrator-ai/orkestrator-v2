import { describe, expect, test } from "bun:test";
import { AGENT_PLATFORMS } from "./agent-platforms.js";
import {
  AGENT_PLATFORM_SETTINGS_LABELS,
  AGENT_PLATFORM_TOOLS,
  missingAgentToolMessage,
} from "./agent-tools.js";

describe("agent tools", () => {
  test("the missing-tool message names the platform and its Settings section", () => {
    expect(missingAgentToolMessage("grok")).toBe(
      "Grok Build is not installed on the machine this runs on. " +
        "To install it, open Settings → Grok, choose that machine and select Install.",
    );
  });

  test("every platform has a section name and a stated tool", () => {
    for (const platform of AGENT_PLATFORMS) {
      expect(AGENT_PLATFORM_SETTINGS_LABELS[platform]).toBeTruthy();
      expect(AGENT_PLATFORM_TOOLS[platform]).not.toBeUndefined();
    }
  });
});

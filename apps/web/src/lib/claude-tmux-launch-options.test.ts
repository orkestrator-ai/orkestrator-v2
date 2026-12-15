import { describe, expect, test } from "bun:test";
import type { ClaudeModel } from "@/lib/claude-types";
import { resolveClaudeTmuxLaunchOptions } from "./claude-tmux-launch-options";

const models: ClaudeModel[] = [
  { id: "default", name: "Default", supportsEffort: true },
  {
    id: "opus",
    name: "Opus",
    supportsEffort: true,
    supportedEffortLevels: ["low", "medium", "high", "xhigh"],
    supportsFastMode: true,
  },
  { id: "haiku", name: "Haiku", supportsEffort: false, supportsFastMode: false },
];

describe("resolveClaudeTmuxLaunchOptions", () => {
  test("starts on the configured model and the picker's default effort", async () => {
    expect(
      await resolveClaudeTmuxLaunchOptions({ configuredModel: "opus", sdkModels: models }),
    ).toEqual({ model: "opus", reasoningEffort: "high", fastMode: false });
  });

  test("an explicit launch option wins over the configured model", async () => {
    expect(
      await resolveClaudeTmuxLaunchOptions({
        model: "opus",
        reasoningEffort: "xhigh",
        fastMode: true,
        configuredModel: "haiku",
        sdkModels: models,
      }),
    ).toEqual({ model: "opus", reasoningEffort: "xhigh", fastMode: true });
  });

  test("lowers an unsupported effort and drops fast mode the model lacks", async () => {
    expect(
      await resolveClaudeTmuxLaunchOptions({
        model: "default",
        reasoningEffort: "max",
        fastMode: true,
        sdkModels: models,
      }),
    ).toEqual({ model: "default", reasoningEffort: "high", fastMode: true });
    expect(
      await resolveClaudeTmuxLaunchOptions({
        model: "haiku",
        reasoningEffort: "high",
        fastMode: true,
        sdkModels: models,
      }),
    ).toEqual({ model: "haiku", fastMode: false });
  });

  test("an unknown model falls back to the catalogue default", async () => {
    expect(
      await resolveClaudeTmuxLaunchOptions({ model: "retired-model", sdkModels: models }),
    ).toEqual({ model: "default", reasoningEffort: "high", fastMode: false });
  });
});

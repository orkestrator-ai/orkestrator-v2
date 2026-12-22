import { describe, expect, test } from "bun:test";
import { claudeLaunchModel } from "./claude-model-catalog.js";
import {
  buildTerminalAgentLaunchCommand,
  isDefaultModelClaudeLaunch,
  withClaudeLaunchModel,
} from "./terminal-agent-launch.js";

const models = [
  { id: "default", resolvedModel: "claude-opus-5-6" },
  { id: "fable", resolvedModel: "claude-fable-5-2" },
];

describe("claudeLaunchModel", () => {
  test("Default and no selection name the model the catalogue lists for Default", () => {
    for (const selected of ["default", " default ", "", undefined]) {
      expect(claudeLaunchModel(selected, models)).toBe("claude-opus-5-6");
    }
  });

  test("an explicit model is left alone", () => {
    expect(claudeLaunchModel("fable", models)).toBe("fable");
  });

  test("a catalogue that does not say leaves the selection as it was", () => {
    expect(claudeLaunchModel("default", undefined)).toBe("default");
    expect(claudeLaunchModel("default", [{ id: "default" }])).toBe("default");
    expect(claudeLaunchModel(undefined, [])).toBeUndefined();
  });
});

describe("a Claude terminal line on the default model", () => {
  const line = (options: { model?: string; initialPrompt?: string; reasoningEffort?: string }) =>
    `${buildTerminalAgentLaunchCommand({ tabType: "claude", ...options })}\n`;

  test("naming the model gives the line the builder writes for that model", () => {
    for (const options of [
      {},
      { initialPrompt: "Explain --model flags" },
      { reasoningEffort: "high", initialPrompt: "Fix $HOME" },
    ]) {
      for (const model of [undefined, "default"]) {
        const data = line({ ...options, model });
        expect(isDefaultModelClaudeLaunch(data)).toBe(true);
        expect(withClaudeLaunchModel(data, "claude-opus-5-6")).toBe(
          line({ ...options, model: "claude-opus-5-6" }),
        );
      }
    }
  });

  test("a line that names a model, or is not the builder's, is not one", () => {
    expect(isDefaultModelClaudeLaunch(line({ model: "fable" }))).toBe(false);
    for (const data of ["claude\n", "claude --dangerously-skip-permissions-x\n", "codex\n"]) {
      expect(isDefaultModelClaudeLaunch(data)).toBe(false);
    }
  });
});

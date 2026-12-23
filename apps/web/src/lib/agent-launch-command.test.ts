import { describe, expect, test } from "bun:test";
import { buildAgentLaunchCommand } from "./agent-launch-command";

describe("buildAgentLaunchCommand", () => {
  test("launches Claude CLI with one-shot model and effort settings", () => {
    expect(
      buildAgentLaunchCommand({
        tabType: "claude",
        initialPrompt: "Review the diff",
        model: "claude-fable-5[1m]",
        reasoningEffort: "xhigh",
      }),
    ).toBe(
      'claude --dangerously-skip-permissions --model "claude-fable-5[1m]" --effort "xhigh" "Review the diff"',
    );
  });

  test("launches Codex CLI with documented model and TOML effort overrides", () => {
    expect(
      buildAgentLaunchCommand({
        tabType: "codex",
        initialPrompt: "Review the diff",
        model: "gpt-5.6-sol",
        reasoningEffort: "high",
      }),
    ).toBe(
      'codex --model "gpt-5.6-sol" --config "model_reasoning_effort=\\"high\\"" "Review the diff"',
    );
  });

  test("keeps a Task environment's Claude out of plan mode by itself", () => {
    expect(buildAgentLaunchCommand({ tabType: "claude", preventPlanMode: true })).toBe(
      "claude --dangerously-skip-permissions --disallowedTools=EnterPlanMode",
    );
  });

  test("passes explicit Fast and Normal choices to Claude's one-shot settings", () => {
    expect(
      buildAgentLaunchCommand({ tabType: "claude", initialPrompt: "Review", fastMode: true }),
    ).toBe('claude --dangerously-skip-permissions --settings "{\\"fastMode\\":true}" "Review"');
    expect(buildAgentLaunchCommand({ tabType: "claude", fastMode: false })).toBe(
      'claude --dangerously-skip-permissions --settings "{\\"fastMode\\":false}"',
    );
  });

  test("passes explicit Fast and Normal choices to Codex's service tier", () => {
    expect(buildAgentLaunchCommand({ tabType: "codex", fastMode: true })).toBe(
      'codex --config "service_tier=\\"priority\\""',
    );
    expect(buildAgentLaunchCommand({ tabType: "codex", fastMode: false })).toBe(
      'codex --config "service_tier=\\"default\\""',
    );
  });

  test("omits a speed from harnesses whose launch command cannot carry one", () => {
    // Grok's terminal command takes no arguments at all, so a Fast choice has
    // nowhere to go. Recording one on the tab would drop it silently.
    expect(buildAgentLaunchCommand({ tabType: "grok", fastMode: true })).toBe("grok");
    expect(buildAgentLaunchCommand({ tabType: "grok", fastMode: false })).toBe("grok");
    expect(buildAgentLaunchCommand({ tabType: "opencode", fastMode: true })).toBe(
      "OPENCODE_DISABLE_AUTOUPDATE=1 opencode",
    );
  });

  test("quotes untrusted model and prompt values as shell arguments", () => {
    expect(
      buildAgentLaunchCommand({
        tabType: "opencode",
        initialPrompt: "Review Bob's change; $(touch /tmp/nope)",
        model: "provider/model'next",
        reasoningEffort: "high",
      }),
    ).toBe(
      'OPENCODE_DISABLE_AUTOUPDATE=1 opencode --model "provider/model\'next" --prompt "Review Bob\'s change; \\$(touch /tmp/nope)"',
    );
  });

  test("omits the synthetic default model and unsupported OpenCode CLI effort", () => {
    expect(
      buildAgentLaunchCommand({
        tabType: "opencode",
        initialPrompt: "Review",
        model: "default",
        reasoningEffort: "xhigh",
      }),
    ).toBe('OPENCODE_DISABLE_AUTOUPDATE=1 opencode --prompt "Review"');
  });

  test("omits Cursor's removed CLI and launches Grok's terminal CLI", () => {
    expect(buildAgentLaunchCommand({ tabType: "cursor" })).toBeNull();
    expect(buildAgentLaunchCommand({ tabType: "grok" })).toBe("grok");
  });

  test("splits Pi's provider/model pair into the two flags it takes", () => {
    // Passing the flat composer id to `--model` would have Pi read the provider
    // prefix as part of a model name and fail to resolve it.
    expect(
      buildAgentLaunchCommand({
        tabType: "pi",
        model: "anthropic/claude-opus-4-5",
        reasoningEffort: "high",
      }),
    ).toBe('pi --provider "anthropic" --model "claude-opus-4-5" --thinking "high"');
  });

  test("keeps a nested Pi model id intact past the provider", () => {
    // OpenRouter-style ids carry their own slashes; only the first one names
    // the provider.
    expect(
      buildAgentLaunchCommand({
        tabType: "pi",
        model: "openrouter/anthropic/claude-opus-4-5",
      }),
    ).toBe('pi --provider "openrouter" --model "anthropic/claude-opus-4-5"');
  });

  test("launches Pi with no flags when nothing was selected", () => {
    expect(buildAgentLaunchCommand({ tabType: "pi" })).toBe("pi");
    expect(buildAgentLaunchCommand({ tabType: "pi", model: "default" })).toBe("pi");
    expect(buildAgentLaunchCommand({ tabType: "pi", initialPrompt: "Review" })).toBe('pi "Review"');
  });

  test("omits the shared default reasoning id from the Pi CLI", () => {
    expect(buildAgentLaunchCommand({ tabType: "pi", reasoningEffort: "default" })).toBe("pi");
  });

  test("preserves multiline and CRLF prompt structure", () => {
    expect(
      buildAgentLaunchCommand({
        tabType: "claude",
        initialPrompt: "Review:\r\n- first\n- second",
      }),
    ).toBe('claude --dangerously-skip-permissions "Review:\r\n- first\n- second"');
  });

  test("supports empty optional values and rejects non-agent tab types", () => {
    expect(buildAgentLaunchCommand({ tabType: "codex" })).toBe("codex");
    expect(
      buildAgentLaunchCommand({
        tabType: "plain",
        initialPrompt: "Review",
      }),
    ).toBeNull();
  });
});

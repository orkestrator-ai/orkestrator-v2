import { describe, expect, test } from "bun:test";
import type { ClaudeModel } from "@/lib/claude-types";
import { FALLBACK_CLAUDE_MODELS } from "@/lib/claude-fallback-models";
import { firstModelFor, type AgentModelCatalog } from "@/lib/agent-launch";
import {
  DEFAULT_MODEL,
  TMUX_FALLBACK_MODELS,
  resolveTmuxModelPreference,
  tmuxModelIsAvailable,
} from "./ClaudeTmuxChatTab.parts";

describe("tmux Claude model preferences", () => {
  test("uses the renderer's single fallback catalogue", () => {
    expect(TMUX_FALLBACK_MODELS).toBe(FALLBACK_CLAUDE_MODELS);
  });

  test("maps Opus 5.5 concrete ids onto the catalogue's aliases", () => {
    expect(resolveTmuxModelPreference("claude-opus-5-5", TMUX_FALLBACK_MODELS)).toBe(DEFAULT_MODEL);
    expect(resolveTmuxModelPreference("claude-opus-5-5[1m]", TMUX_FALLBACK_MODELS)).toBe("opus");
    expect(tmuxModelIsAvailable("claude-opus-5-5[1m]", TMUX_FALLBACK_MODELS)).toBe(true);
  });

  test("maps Sonnet 5.5 and the previous Sonnet onto the catalogue's alias", () => {
    expect(resolveTmuxModelPreference("claude-sonnet-5-5", TMUX_FALLBACK_MODELS)).toBe("sonnet");
    expect(resolveTmuxModelPreference("claude-sonnet-5", TMUX_FALLBACK_MODELS)).toBe("sonnet");
  });

  test("still maps the previous Opus ids", () => {
    expect(resolveTmuxModelPreference("claude-opus-5", TMUX_FALLBACK_MODELS)).toBe(DEFAULT_MODEL);
    expect(resolveTmuxModelPreference("claude-opus-5[1m]", TMUX_FALLBACK_MODELS)).toBe("opus");
  });

  test("upgrades a saved Fable 5 selection to Fable 5.2", () => {
    expect(resolveTmuxModelPreference("claude-fable-5", TMUX_FALLBACK_MODELS)).toBe("fable");
    expect(resolveTmuxModelPreference("claude-fable-5[1m]", TMUX_FALLBACK_MODELS)).toBe("fable");
    const launchCatalog: AgentModelCatalog = {
      claude: FALLBACK_CLAUDE_MODELS.map((model) => ({
        ...model,
        reasoningEfforts: model.supportedEffortLevels ?? [],
      })),
      codex: [],
      opencode: [],
    };
    expect(resolveTmuxModelPreference("claude-fable-5", TMUX_FALLBACK_MODELS)).toBe(
      firstModelFor("claude", launchCatalog, { claude: "claude-fable-5" }),
    );
  });

  test("keeps an id the catalogue still offers instead of remapping it", () => {
    // An environment on an older Claude Code still reports Fable 5; the
    // legacy mapping must not steer that choice to a model it cannot run.
    const older: ClaudeModel[] = [
      { id: "default", name: "Default (recommended)" },
      { id: "claude-fable-5[1m]", name: "Fable" },
    ];
    expect(resolveTmuxModelPreference("claude-fable-5[1m]", older)).toBe("claude-fable-5[1m]");
    expect(tmuxModelIsAvailable("claude-fable-5[1m]", older)).toBe(true);
  });

  test("keeps a fallback Fable choice on an environment still reporting Fable 5.1", () => {
    // Saved offline against the fallback catalogue, then read back by an
    // environment whose Claude Code lists Fable 5.1 as `fable[1m]`.
    const older: ClaudeModel[] = [
      { id: "default", name: "Default (recommended)", resolvedModel: "claude-opus-5-5" },
      { id: "fable[1m]", name: "Fable", resolvedModel: "claude-fable-5-1" },
    ];
    expect(resolveTmuxModelPreference("fable", older)).toBe("fable[1m]");
    expect(tmuxModelIsAvailable("fable", older)).toBe(true);
    const launchCatalog: AgentModelCatalog = {
      claude: older.map((model) => ({ ...model, reasoningEfforts: [] })),
      codex: [],
      opencode: [],
    };
    expect(firstModelFor("claude", launchCatalog, { claude: "fable" })).toBe("fable[1m]");
  });

  test("uses the legacy alias map against an older catalogue that still reports opus[1m]", () => {
    // `claude-opus-4-8` has no superseded chain, so only the legacy map can
    // place it; on an older CLI that map's target must still be honoured.
    const older: ClaudeModel[] = [
      { id: "default", name: "Default (recommended)", resolvedModel: "claude-opus-5-5" },
      { id: "opus[1m]", name: "Opus (1M context)", resolvedModel: "claude-opus-5-5[1m]" },
    ];
    expect(resolveTmuxModelPreference("claude-opus-4-8", older)).toBe(DEFAULT_MODEL);
    expect(resolveTmuxModelPreference("claude-opus-5-5[1m]", older)).toBe("opus[1m]");
    expect(resolveTmuxModelPreference("opus", older)).toBe("opus[1m]");
    expect(resolveTmuxModelPreference("claude-haiku-4-5", older)).toBe(DEFAULT_MODEL);
    expect(tmuxModelIsAvailable("claude-haiku-4-5", older)).toBe(false);
  });

  test("falls back to the default for an unknown or missing id", () => {
    expect(resolveTmuxModelPreference("claude-unknown", TMUX_FALLBACK_MODELS)).toBe(DEFAULT_MODEL);
    expect(resolveTmuxModelPreference(undefined, TMUX_FALLBACK_MODELS)).toBe(DEFAULT_MODEL);
    expect(tmuxModelIsAvailable("claude-unknown", TMUX_FALLBACK_MODELS)).toBe(false);
  });
});

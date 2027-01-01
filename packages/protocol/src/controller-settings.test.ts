import { describe, expect, test } from "bun:test";
import type { BackendId } from "./federation";
import {
  MAX_INHERITED_SETTINGS_BYTES,
  handedDownAgentPlatforms,
  newlyEnabledAgentPlatforms,
  parseControllerSettingsStore,
  parseInheritedGlobalSettings,
  pickHandedDownSettings,
} from "./controller-settings";

describe("controller settings snapshots", () => {
  test("rejects malformed objects and arrays", () => {
    for (const value of [null, [], "settings", 1, new Date(), { toJSON: () => [] }]) {
      expect(() => parseInheritedGlobalSettings(value)).toThrow();
    }
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => parseInheritedGlobalSettings(circular)).toThrow("plain JSON");
    expect(parseInheritedGlobalSettings({ reviewInstruction: "ok", githubToken: "drop" })).toEqual({
      reviewInstruction: "ok",
    });
  });

  test("hands Auto-steer down, including an explicit off", () => {
    expect(parseInheritedGlobalSettings({ autoSteer: true })).toEqual({ autoSteer: true });
    expect(parseInheritedGlobalSettings({ autoSteer: false })).toEqual({ autoSteer: false });
    expect(parseInheritedGlobalSettings({ usageLimitAutoResume: true })).toEqual({
      usageLimitAutoResume: true,
    });
  });

  test("bounds serialized UTF-8 bytes, including the JSON envelope", () => {
    const overhead = new TextEncoder().encode(JSON.stringify({ reviewInstruction: "" })).length;
    const instruction = "é".repeat(Math.floor((MAX_INHERITED_SETTINGS_BYTES - overhead) / 2));
    const remaining =
      MAX_INHERITED_SETTINGS_BYTES - overhead - new TextEncoder().encode(instruction).length;
    const boundary = { reviewInstruction: instruction + "a".repeat(remaining) };
    expect(parseInheritedGlobalSettings(boundary)).toEqual(boundary);
    expect(() =>
      parseInheritedGlobalSettings({ reviewInstruction: boundary.reviewInstruction + "a" }),
    ).toThrow("too large");
  });

  test("filters corrupt persisted entries and retains valid receipt order", () => {
    const valid = {
      controllerId: "bk_command" as BackendId,
      changedAt: "2026-10-22T00:00:00.000Z",
      settings: { terminalScrollback: 5000, terminalLinkDefaultTarget: "browser-tab" },
    };
    expect(
      parseControllerSettingsStore({
        entries: [
          null,
          [],
          {},
          { ...valid, controllerId: "bad id" },
          { ...valid, changedAt: "invalid" },
          { ...valid, settings: [] },
          valid,
        ],
      }),
    ).toEqual({ version: 1, entries: [valid] });
    expect(parseControllerSettingsStore([])).toEqual({ version: 1, entries: [] });
  });
});

describe("agent platforms a command node hands down", () => {
  test("travel beside the preferences and are never one of them", () => {
    const sent = pickHandedDownSettings({
      terminalScrollback: 5_000,
      enabledAgentPlatforms: ["grok", "claude"],
      githubToken: "drop",
    });
    expect(sent).toEqual({ terminalScrollback: 5_000, enabledAgentPlatforms: ["grok", "claude"] });
    // What a leaf lays over its own settings, on this release and on older ones.
    expect(parseInheritedGlobalSettings(sent)).toEqual({ terminalScrollback: 5_000 });
    expect(handedDownAgentPlatforms(sent)?.toSorted()).toEqual(["claude", "grok"]);
  });

  test("a list that was not sent differs from an empty one; unknown platforms are dropped", () => {
    expect(handedDownAgentPlatforms({ terminalScrollback: 5_000 })).toBeUndefined();
    expect(handedDownAgentPlatforms({ enabledAgentPlatforms: "claude" })).toBeUndefined();
    expect(handedDownAgentPlatforms(null)).toBeUndefined();
    expect(handedDownAgentPlatforms({ enabledAgentPlatforms: [] })).toEqual([]);
    expect(handedDownAgentPlatforms({ enabledAgentPlatforms: ["claude", "later", 1] })).toEqual([
      "claude",
    ]);
  });

  test("only what was enabled since the last list is new", () => {
    // Just attached: nothing was sent before.
    expect(newlyEnabledAgentPlatforms(undefined, ["claude", "codex"])).toEqual(["claude", "codex"]);
    expect(
      newlyEnabledAgentPlatforms({ enabledAgentPlatforms: ["claude"] }, ["claude", "codex"]),
    ).toEqual(["codex"]);
    expect(newlyEnabledAgentPlatforms({ enabledAgentPlatforms: ["claude", "codex"] }, [])).toEqual(
      [],
    );
    // Attached before lists were sent: nothing is known to be new.
    expect(newlyEnabledAgentPlatforms({}, ["claude", "codex"])).toEqual([]);
  });

  test("the remembered list is read back, and a malformed one is left out", () => {
    const entry = {
      controllerId: "bk_command" as BackendId,
      changedAt: "2026-10-22T00:00:00.000Z",
      settings: {},
    };
    const read = (enabledAgentPlatforms: unknown) =>
      parseControllerSettingsStore({ entries: [{ ...entry, enabledAgentPlatforms }] }).entries;
    expect(read(["claude"])).toEqual([{ ...entry, enabledAgentPlatforms: ["claude"] }]);
    expect(read([])).toEqual([{ ...entry, enabledAgentPlatforms: [] }]);
    expect(read("claude")).toEqual([entry]);
  });
});

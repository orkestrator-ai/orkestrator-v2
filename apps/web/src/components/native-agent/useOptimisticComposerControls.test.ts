import { describe, expect, test } from "bun:test";
import type { NativeAgentComposerState } from "@orkestrator/protocol/native-agent";
import {
  overlayPendingComposerControls,
  pendingComposerControlsFromUpdate,
} from "./useOptimisticComposerControls";

const composer: NativeAgentComposerState = {
  models: [],
  selectedModelId: "model-a",
  selectedReasoningId: "low",
  fastModeEnabled: false,
  fastModeAvailable: true,
  selectedModeId: "build",
  modes: [
    { id: "build", label: "Build" },
    { id: "plan", label: "Plan" },
  ],
  selectedExecutionProfileId: "build",
  selectedApprovalModeId: "ask",
};

describe("pendingComposerControlsFromUpdate", () => {
  test("maps each control to the composer field its picker reads", () => {
    expect(
      pendingComposerControlsFromUpdate({
        modelId: "model-b",
        reasoningId: "high",
        fastMode: true,
        mode: "plan",
        executionProfileId: "reviewer",
        includeLocalSettings: false,
        promptSuggestions: true,
        approvalMode: "auto",
      }),
    ).toEqual({
      selectedModelId: "model-b",
      selectedReasoningId: "high",
      fastModeEnabled: true,
      selectedModeId: "plan",
      selectedExecutionProfileId: "reviewer",
      includeLocalSettings: false,
      promptSuggestionsEnabled: true,
      selectedApprovalModeId: "auto",
    });
  });

  test("leaves parameters and default persistence to the backend's answer", () => {
    expect(
      pendingComposerControlsFromUpdate({
        parameterValues: { verbosity: "high" },
        persistDefaults: true,
      }),
    ).toEqual({});
  });

  test("a cleared execution profile shows as unset", () => {
    const pending = pendingComposerControlsFromUpdate({ executionProfileId: null });
    expect("selectedExecutionProfileId" in pending).toBe(true);
    expect(pending.selectedExecutionProfileId).toBeUndefined();
  });
});

describe("overlayPendingComposerControls", () => {
  test("shows pending choices over the projected composer without changing it", () => {
    const shown = overlayPendingComposerControls(composer, {
      selectedModeId: "plan",
      selectedApprovalModeId: "auto",
    });
    expect(shown?.selectedModeId).toBe("plan");
    expect(shown?.selectedApprovalModeId).toBe("auto");
    expect(shown?.selectedModelId).toBe("model-a");
    expect(composer.selectedModeId).toBe("build");
  });

  test("returns the projected composer itself when nothing is pending", () => {
    expect(overlayPendingComposerControls(composer, {})).toBe(composer);
    expect(overlayPendingComposerControls(undefined, { selectedModeId: "plan" })).toBeUndefined();
  });
});

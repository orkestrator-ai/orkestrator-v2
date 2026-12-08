import { describe, expect, mock, test } from "bun:test";
import { UnconfirmedComposerControlsError } from "@/lib/native-composer-controls";
import { act, renderHook } from "@testing-library/react";
import type {
  NativeAgentComposerState,
  NativeAgentControlUpdate,
} from "@orkestrator/protocol/native-agent";
import {
  overlayPendingComposerControls,
  pendingComposerControlsFromUpdate,
  useOptimisticComposerControls,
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

describe("useOptimisticComposerControls", () => {
  test("retains the next choice while ordered writes complete, including after a rejection", async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    const third = Promise.withResolvers<void>();
    const updateControls = mock(async (_update: NativeAgentControlUpdate) => {})
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(third.promise);
    const onError = mock(() => {});
    const { result } = renderHook(() =>
      useOptimisticComposerControls({ composer, updateControls, onError }),
    );
    let settled!: Promise<boolean>;
    let drained = false;

    await act(async () => {
      void result.current.apply({ modelId: "model-b" });
      void result.current.apply({ modelId: "model-c" });
      void result.current.apply({ modelId: "model-d" });
      settled = result.current.settled().then((confirmed) => {
        drained = true;
        return confirmed;
      });
    });
    expect(updateControls.mock.calls.map(([update]) => update)).toEqual([{ modelId: "model-b" }]);
    expect(result.current.displayComposer?.selectedModelId).toBe("model-d");

    await act(async () => first.resolve());
    expect(updateControls.mock.calls.map(([update]) => update)).toEqual([
      { modelId: "model-b" },
      { modelId: "model-c" },
    ]);
    expect(result.current.displayComposer?.selectedModelId).toBe("model-d");
    expect(drained).toBe(false);

    const failure = new Error("model-c refused");
    await act(async () => second.reject(failure));
    expect(onError).toHaveBeenCalledWith(failure);
    expect(updateControls.mock.calls.map(([update]) => update)).toEqual([
      { modelId: "model-b" },
      { modelId: "model-c" },
      { modelId: "model-d" },
    ]);
    expect(result.current.displayComposer?.selectedModelId).toBe("model-d");
    expect(drained).toBe(false);

    await act(async () => third.resolve());
    expect(await settled).toBe(true);
    expect(result.current.pending).toEqual({});
  });

  test("refuses to release a send when an accepted write could not be confirmed", async () => {
    const response = Promise.withResolvers<void>();
    const onError = mock(() => {});
    const { result } = renderHook(() =>
      useOptimisticComposerControls({ composer, updateControls: () => response.promise, onError }),
    );
    let settled!: Promise<boolean>;
    act(() => {
      void result.current.apply({ mode: "plan" });
      settled = result.current.settled();
    });
    const failure = new UnconfirmedComposerControlsError();
    await act(async () => response.reject(failure));
    expect(await settled).toBe(false);
    expect(result.current.pending).toEqual({});
    expect(onError).toHaveBeenCalledWith(failure);
  });

  test("releases a send waiter with false when the composer unmounts", async () => {
    const response = Promise.withResolvers<void>();
    const { result, unmount } = renderHook(() =>
      useOptimisticComposerControls({
        composer,
        updateControls: () => response.promise,
        onError: () => {},
      }),
    );
    let settled!: Promise<boolean>;
    act(() => {
      void result.current.apply({ mode: "plan" });
      settled = result.current.settled();
    });
    unmount();
    expect(await settled).toBe(false);
    await act(async () => response.resolve());
  });
});

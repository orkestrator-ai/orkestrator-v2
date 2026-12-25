import { useCallback } from "react";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { flowGraphViewKey } from "@/stores/flowGraphViewStore";
import { useFlowReaderPin, useFlowReaderStore } from "@/stores/flowReaderStore";
import type { BuildPipeline } from "@/stores/buildPipelineStore";
import { pipelineFlowModel, testStepNodeId } from "./pipeline-flow";

/** The flow view key of a pipeline, or of one of its review passes. */
export function pipelineFlowViewKey(pipelineId: string, passKey?: string): string {
  return passKey ? `${pipelineId}\u0000${passKey}` : pipelineId;
}

/**
 * The step pinned in a pipeline view's inspector, remembered across a reload
 * of the window for the view on this node. Null follows the pipeline.
 */
export function usePipelineFlowPin(
  pipelineId: string,
  passKey?: string,
): [string | null, (id: string | null) => void] {
  const nodeId = useScopesWithCommandFallback().scope.nodeId;
  return useFlowReaderPin(flowGraphViewKey(nodeId, pipelineFlowViewKey(pipelineId, passKey)));
}

/** Makes a build's view open on its Test step, for a link from another surface. */
export function usePinTestStep(): (pipeline: BuildPipeline) => void {
  const nodeId = useScopesWithCommandFallback().scope.nodeId;
  return useCallback(
    (pipeline) => {
      const testStep = testStepNodeId(pipelineFlowModel(pipeline, null));
      if (!testStep) return;
      useFlowReaderStore
        .getState()
        .setPinned(flowGraphViewKey(nodeId, pipelineFlowViewKey(pipeline.id)), testStep);
    },
    [nodeId],
  );
}

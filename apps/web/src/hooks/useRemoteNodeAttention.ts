import { useEffect, useRef } from "react";

import type { EnvironmentAttentionEvent } from "@orkestrator/protocol/environment-attention";
import type { BackendId } from "@orkestrator/protocol/federation";

import { commandBackendClient, machineBackendClient } from "@/lib/backend/client";
import { startWindowAttention, type AttentionSource } from "@/lib/federation/window-attention";
import { takeInterruptionNotice } from "@/lib/interruption-notice";
import { useScopesWithCommandFallback } from "@/lib/node-scope/providers";
import { portalStore } from "@/lib/portal/portal-store";

/**
 * `environment-attention` from every other node of this window, through the
 * window's attention service (`lib/federation/window-attention.ts`, plan item
 * 5001): a leaf shown in the window's own tree on its warm or live scope, any
 * other node through the command node's relay (`subscribeNodeEvents`).
 *
 * Each `(nodeId, attentionId)` reaches `onAttention` once, across sources and
 * resubscriptions. Attention missed while the link was down is not replayed,
 * because a late sound is not state, apart from the notice a node keeps about
 * agents its own update or restart cut off.
 */
export function useRemoteNodeAttention(
  onAttention: (nodeId: string, event: EnvironmentAttentionEvent, source: AttentionSource) => void,
): void {
  const { windowScope } = useScopesWithCommandFallback();
  const handler = useRef(onAttention);
  useEffect(() => {
    handler.current = onAttention;
  });

  useEffect(() => {
    const service = startWindowAttention({
      windowScope,
      onAttention: (nodeId, event, source) => handler.current(nodeId, event, source),
      takeNotice: (nodeId) =>
        takeInterruptionNotice(machineBackendClient(commandBackendClient, nodeId)),
    });
    return () => service.stop();
  }, [windowScope]);
}

/**
 * How a desktop notification names another node's environment: by its project
 * and its own name, from that node's summary, which every tier has. Never by
 * its machine: a notification is shown outside the app and names no host.
 */
export function remoteAttentionTarget(
  nodeId: string,
  projectId: string,
  environmentId: string,
): { nodeId: BackendId; label: string | null; home: boolean } {
  const node = portalStore.store.getState().nodes.find((candidate) => candidate.nodeId === nodeId);
  const project = node?.projects.find((candidate) => candidate.ref.projectId === projectId);
  const environment = node?.environments.find(
    (candidate) => candidate.ref.environmentId === environmentId,
  );
  const environmentName = environment?.isProjectHome ? "Project home" : environment?.name;
  return {
    nodeId: nodeId as BackendId,
    label: [project?.name, environmentName].filter(Boolean).join(" · ") || null,
    home: environment?.isProjectHome === true,
  };
}

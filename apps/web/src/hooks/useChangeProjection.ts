import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import {
  environmentChangeResourceKey,
  type CanonicalToolPresentation,
  type ChangeProjection,
} from "@orkestrator/protocol/change-resources";
import {
  requestToolPresentation,
  subscribeToolPresentation,
  subscribeChangeResource,
} from "@/lib/changes/subscriptions";
import { useNodeScope } from "@/lib/node-scope/providers";
import { toolPresentationKey, useChangeProjectionStore } from "@/stores/changeProjectionStore";

/**
 * The backend's projection for one change resource, kept current by the
 * shared subscription. `undefined` until the first read answers (or when the
 * backend has no change tracking); the caller then shows its loading or
 * legacy state — never a locally computed number.
 */
export function useChangeProjection(
  resourceKey: string | null | undefined,
): ChangeProjection | undefined {
  const nodeScope = useNodeScope();
  useEffect(() => {
    if (!resourceKey) return;
    return subscribeChangeResource(resourceKey, nodeScope);
  }, [nodeScope, resourceKey]);
  return useChangeProjectionStore((state) =>
    resourceKey ? state.projections.get(resourceKey) : undefined,
  );
}

export function useEnvironmentChangeProjection(environmentId: string | null | undefined) {
  return useChangeProjection(environmentId ? environmentChangeResourceKey(environmentId) : null);
}

/** Content generation of a live resource; changes even when counts do not. */
export function useChangeContentGeneration(resourceKey: string | null | undefined) {
  return useChangeProjectionStore((state) =>
    resourceKey ? state.contentGenerations.get(resourceKey) : undefined,
  );
}

export interface ToolChangeScope {
  environmentId: string;
  provider: string;
  conversationId: string;
}

/**
 * A transcript tool row's change presentation plus the projections of each
 * role it references. `revisionHint` (for example the row's tool state) makes
 * the row ask again when its transcript part moved on.
 */
export function useToolChangePresentation(
  scope: ToolChangeScope | null,
  callId: string | undefined,
  revisionHint?: string,
): {
  presentation: CanonicalToolPresentation | null | undefined;
  projections: Array<{
    role: "payload" | "effect" | "observation";
    prominence: "primary" | "secondary";
    projection: ChangeProjection | undefined;
  }>;
} {
  const key =
    scope && callId
      ? toolPresentationKey(scope.environmentId, scope.provider, scope.conversationId, callId)
      : null;
  const nodeScope = useNodeScope();
  useEffect(() => {
    if (!scope || !callId) return;
    const release = subscribeToolPresentation(scope, callId, nodeScope);
    if (revisionHint !== undefined) requestToolPresentation(scope, callId, true, nodeScope);
    return release;
  }, [nodeScope, scope, callId, revisionHint]);
  const presentation = useChangeProjectionStore((state) =>
    key ? state.toolPresentations.get(key) : undefined,
  );
  const changeKeys = presentation?.changes.map((change) => change.resourceKey).join("\n") ?? "";
  useEffect(() => {
    if (!changeKeys) return;
    const releases = changeKeys
      .split("\n")
      .map((resourceKey) => subscribeChangeResource(resourceKey, nodeScope));
    return () => {
      for (const release of releases) release();
    };
  }, [changeKeys, nodeScope]);
  // Only this row's own projections: a change to any other resource on the
  // node must not render it (plan item 2004, R-3).
  const projections = useChangeProjectionStore(
    useShallow((state) =>
      (presentation?.changes ?? []).map((change) => state.projections.get(change.resourceKey)),
    ),
  );
  return {
    presentation,
    projections: (presentation?.changes ?? []).map((change, index) => ({
      role: change.role,
      prominence: change.prominence,
      projection: projections[index],
    })),
  };
}

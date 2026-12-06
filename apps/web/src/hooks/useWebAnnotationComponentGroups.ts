import { useEffect, useEffectEvent, useState } from "react";
import type { WebAnnotationComponentGroupsResult } from "@orkestrator/protocol/web-annotations";
import {
  describeWebAnnotationError,
  isWebAnnotationCursorError,
} from "@/lib/web-annotations/client";
import {
  componentGroupQueryKey,
  readComponentGroups,
  type ComponentGroupQuery,
} from "@/lib/web-annotations/component-groups";
import { useWebAnnotationCache, useWebAnnotationScope } from "./useWebAnnotations";

export interface ComponentGroupsView {
  status: "idle" | "loading" | "ready" | "error";
  data: WebAnnotationComponentGroupsResult | null;
  error: string | null;
  staleCursor?: boolean;
}

const IDLE: ComponentGroupsView = Object.freeze({ status: "idle", data: null, error: null });

/**
 * Read shared-component groups while mounted and again whenever the
 * environment's synced revision moves, so a change made anywhere (another
 * client, a reselection, a resolve) shows without a reload. The previous
 * answer stays visible while the next one loads.
 */
export function useWebAnnotationComponentGroups(
  environmentId: string | null,
  query: ComponentGroupQuery | null,
) {
  const scope = useWebAnnotationScope();
  const cache = useWebAnnotationCache(environmentId);
  const revision = cache.revision;
  const generation = cache.generation;
  const connection = cache.connection;
  const [attempt, setAttempt] = useState(0);
  const key = query ? componentGroupQueryKey(query) : "";
  const [state, setState] = useState<{ for: string; view: ComponentGroupsView }>({
    for: "",
    view: IDLE,
  });
  const requestKey = environmentId && query ? `${environmentId}\0${key}\0${attempt}` : "";
  // Read by its key, so a new query object with the same key is not a new read.
  const currentQuery = useEffectEvent(() => query);

  useEffect(() => {
    const latest = currentQuery();
    if (!environmentId || !latest) return;
    let cancelled = false;
    readComponentGroups(environmentId, latest, { generation, revision, connection }, scope).then(
      (data) => {
        if (!cancelled) setState({ for: requestKey, view: { status: "ready", data, error: null } });
      },
      (error: unknown) => {
        if (cancelled) return;
        setState({
          for: requestKey,
          view: {
            status: "error",
            data: null,
            error: describeWebAnnotationError(error),
            staleCursor: Boolean(latest.cursor) && isWebAnnotationCursorError(error),
          },
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [environmentId, key, revision, generation, connection, scope, requestKey]);

  const view: ComponentGroupsView = !requestKey
    ? IDLE
    : state.for === requestKey
      ? state.view
      : { status: "loading", data: null, error: null };
  return { ...view, retry: () => setAttempt((current) => current + 1) };
}

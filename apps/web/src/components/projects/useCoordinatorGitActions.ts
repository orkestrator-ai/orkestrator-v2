import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type {
  CoordinatorSnapshot,
  ProjectGitStatus,
  ProjectGitSwitchConfirmation,
} from "@orkestrator/protocol/coordinator";
import { checkUpstreamMergeOffer } from "@/lib/coordinator-upstream-check";
import { useNodeScope } from "@/lib/node-scope/providers";
import type { RunCoordinatorAction } from "./useCoordinatorActions";
import { useScopeBackend } from "@/hooks/useScopeBackend";

/** How long a message waits on the pre-send fetch before it is sent without merging. */
const UPSTREAM_CHECK_TIMEOUT_MS = 5_000;

interface UseCoordinatorGitActionsOptions {
  projectId: string;
  snapshot: CoordinatorSnapshot | null;
  setGit: (status: ProjectGitStatus) => void;
  refreshView: () => Promise<void>;
  runAction: RunCoordinatorAction;
}

/** What the panel does to the project's checkout: fetch, sync, switch and support older nodes. */
export function useCoordinatorGitActions({
  projectId,
  snapshot,
  setGit,
  refreshView,
  runAction,
}: UseCoordinatorGitActionsOptions) {
  const nodeBackend = useScopeBackend();
  // The node whose project this is: the one `useEnvironmentStore` reads.
  const scope = useNodeScope();
  const upstreamCheckLifetimeRef = useRef<AbortController | null>(null);
  useEffect(() => {
    const lifetime = new AbortController();
    upstreamCheckLifetimeRef.current = lifetime;
    return () => lifetime.abort();
  }, [projectId]);
  const snapshotRef = useRef(snapshot);
  // Before the handlers below read it.
  useLayoutEffect(() => {
    snapshotRef.current = snapshot;
  });
  // The refused or failed action may have left the status it read stale.
  const rereadStatus = useCallback(() => {
    void nodeBackend
      .getProjectGitStatus(projectId)
      .then(setGit)
      .catch(() => undefined);
  }, [projectId, setGit, nodeBackend]);
  const runGit = useCallback(
    (
      kind: "fetch" | "sync" | "switch",
      ref?: string,
      confirmation?: ProjectGitSwitchConfirmation,
    ) =>
      runAction(
        kind,
        async () => {
          const next =
            kind === "fetch"
              ? await nodeBackend.fetchProjectGit(projectId, true)
              : kind === "sync"
                ? await nodeBackend.syncProjectGit(projectId)
                : await nodeBackend.switchProjectGitBranch(
                    projectId,
                    ref!,
                    confirmation
                      ? {
                          confirmationToken: confirmation.token,
                          includeNestedRepositories: confirmation.requiresEnhancedConfirmation,
                        }
                      : {},
                  );
          setGit(next);
          await refreshView();
        },
        { failureMessage: `Git ${kind} failed`, onFailure: rereadStatus },
      ),
    [projectId, refreshView, rereadStatus, runAction, setGit, nodeBackend],
  );
  /** Asks the backend what switching would discard; `onReady` receives the answer to confirm. */
  const prepareSwitch = useCallback(
    (ref: string, onReady: (confirmation: ProjectGitSwitchConfirmation) => void) =>
      runAction(
        "switch",
        async () => onReady(await nodeBackend.prepareProjectGitBranchSwitch(projectId, ref)),
        { failureMessage: "Could not prepare branch switch", onFailure: rereadStatus },
      ),
    [projectId, rereadStatus, runAction, nodeBackend],
  );
  // Compatibility for nodes predating backendMessageSync. Their check can
  // offer a clean fast-forward or report one it applied after a slow fetch.
  const confirmUpstreamMerge = useCallback(
    async (conversation: { role?: string }) => {
      const lifetime = upstreamCheckLifetimeRef.current;
      if (!lifetime || lifetime.signal.aborted) return false;
      // Only older nodes require the panel to perform the preflight.
      if (conversation.role === "side" || snapshotRef.current?.backendMessageSync) return;
      let cancel!: () => void;
      const cancelled = new Promise<false>((resolve) => {
        cancel = () => resolve(false);
        lifetime.signal.addEventListener("abort", cancel, { once: true });
      });
      try {
        // An unreachable or slow remote is no reason to hold the message: past
        // the bound it is sent without merging, and the fetch still lands.
        let timer: ReturnType<typeof setTimeout> | undefined;
        const check = await Promise.race([
          cancelled,
          checkUpstreamMergeOffer(projectId, {
            scope,
            onStatus: (fetched) => {
              if (!lifetime.signal.aborted) setGit(fetched);
            },
          }).catch(() => null),
          new Promise<null>((resolve) => {
            timer = setTimeout(() => resolve(null), UPSTREAM_CHECK_TIMEOUT_MS);
          }),
        ]).finally(() => clearTimeout(timer));
        if (lifetime.signal.aborted || check === false) return false;
        if (check && !check.offer && check.reason === "fast-forwarded") {
          // The backend already merged what it had fetched; the header has the
          // status, and the view picks up the new commit before sending.
          await refreshView().catch(() => undefined);
          return lifetime.signal.aborted ? false : undefined;
        }
        if (!check?.offer) return;
        await runAction(
          "sync",
          async () => {
            const synced = await nodeBackend.syncProjectGit(projectId);
            if (lifetime.signal.aborted) return;
            setGit(synced);
            await refreshView();
          },
          {
            failureMessage: "Could not merge the upstream commits",
            ignoreFailure: (cause) =>
              lifetime.signal.aborted ||
              (cause instanceof Error &&
                cause.message === "Stop the active coordinator turn before changing the checkout"),
            onFailure: rereadStatus,
          },
        );
        return lifetime.signal.aborted ? false : undefined;
      } finally {
        lifetime.signal.removeEventListener("abort", cancel);
      }
    },
    [projectId, refreshView, rereadStatus, runAction, scope, setGit, nodeBackend],
  );
  return { runGit, prepareSwitch, confirmUpstreamMerge };
}

import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { errorText } from "@/components/settings/machines/machine-ui";
import { environmentStore, useEnvironmentStore } from "@/stores/environmentStore";
import { uiStore, useUIStore } from "@/stores/uiStore";
import { useProjectStore } from "@/stores/projectStore";
// From their own module: `useFilesPanel` (the files panel's hook) loads with the panel (plan item 3003).
import {
  ensureProjectHomeInStore,
  isProjectHomeDeletionInProgress,
} from "@/lib/project-home-ensures";
import { filesPanelStore, projectRootFilesTargetId } from "@/stores/filesPanelStore";
import { useNodeScope } from "@/lib/node-scope/providers";
import { findProjectHomeEnvironment } from "@/lib/project-home";

const CLEANUP_IN_PROGRESS_MESSAGE =
  "Project home cleanup is in progress. Retry after cleanup finishes.";

/** Keep toolbar targeting on Home while board panels can obscure its panes. */
export function useProjectHomeActivation(startAllowed = true) {
  const selectedProjectId = useUIStore((state) => state.selectedProjectId);
  const selectionRevision = useUIStore((state) => state.projectSelectionRevision);
  const selectedEnvironmentId = useUIStore((state) => state.selectedEnvironmentId);
  // A transcript link shows Home as it is: ensuring it would start a stopped one.
  const navigationOnly = useUIStore((state) => state.navigationOnly);
  const projectPending = useProjectStore(
    (state) =>
      !state.hasLoaded && !state.projects.some((project) => project.id === selectedProjectId),
  );
  const checkoutPath = useProjectStore(
    (state) =>
      state.projects.find((project) => project.id === selectedProjectId)?.localPath?.trim() || null,
  );
  const projectDeleting = useProjectStore((state) =>
    selectedProjectId ? state.deletingProjects.has(selectedProjectId) : false,
  );
  const homeDeleting = useEnvironmentStore((state) =>
    state.environments.some(
      (environment) =>
        environment.projectId === selectedProjectId &&
        environment.projectHome &&
        (state.deletingEnvironments.has(environment.id) ||
          environment.deletionRequestedAt ||
          environment.lifecycleOperation === "deleting"),
    ),
  );
  const selectedHomeId = useEnvironmentStore(
    (state) =>
      state.environments.find(
        (environment) => environment.id === selectedEnvironmentId && environment.projectHome,
      )?.id ?? null,
  );
  // The selected project's node: its home and files panel tabs are that node's.
  const scope = useNodeScope();
  const [failure, setFailure] = useState<{ key: string; message: string } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const reconciled = useRef<string | null>(null);
  const suppressedSelection = useRef<string | null>(null);
  const retry = useCallback(() => {
    suppressedSelection.current = null;
    setAttempt((value) => value + 1);
  }, []);
  const selectionKey = `${selectedProjectId}\0${selectionRevision}`;
  const key = `${selectionKey}\0${checkoutPath}\0${attempt}`;
  const cleanupInProgress = Boolean(selectedProjectId) && (projectDeleting || homeDeleting);
  // Recorded while rendering so the message stays for this key after the
  // deletion signal goes away; the layout effect below suppresses the ensure.
  if (
    cleanupInProgress &&
    (failure?.key !== key || failure.message !== CLEANUP_IN_PROGRESS_MESSAGE)
  ) {
    setFailure({ key, message: CLEANUP_IN_PROGRESS_MESSAGE });
  }

  useLayoutEffect(() => {
    if (!selectedProjectId) return;
    // Held across the ensure below: the scope may be disposed by the time it answers.
    const uiApi = scope.store(uiStore);
    if (projectDeleting || homeDeleting) {
      suppressedSelection.current = selectionKey;
      return;
    }
    // Deletion can remove its final signal along with the record. Do not turn
    // that disappearance into a new ensure until the user navigates again.
    if (suppressedSelection.current === selectionKey) return;
    if (selectedEnvironmentId && !selectedHomeId) {
      reconciled.current = null;
      return;
    }
    if (!checkoutPath) {
      // Another node's workspace selects its requested project before the first snapshot arrives.
      // Only a known project (or a completed snapshot) can confirm no checkout.
      if (projectPending) return;
      const ui = uiApi.getState();
      if (selectedHomeId) ui.selectEnvironment(null);
      if (ui.projectBoardTab === "home") ui.setProjectBoardTab("coordinator");
      reconciled.current = null;
      return;
    }
    const known = findProjectHomeEnvironment(
      scope.store(environmentStore).getState().environments,
      selectedProjectId,
    );
    if (!selectedEnvironmentId && known) {
      reconciled.current = null;
      scope
        .store(filesPanelStore)
        .getState()
        .movePullRequestTabs(projectRootFilesTargetId(selectedProjectId), known.id);
      uiApi.getState().selectEnvironment(known.id);
      return;
    }
    if (!startAllowed || navigationOnly || reconciled.current === key) return;
    let cancelled = false;
    void ensureProjectHomeInStore(selectedProjectId, scope)
      .then((home) => {
        const ui = uiApi.getState();
        if (
          cancelled ||
          scope.disposed ||
          ui.selectedProjectId !== selectedProjectId ||
          isProjectHomeDeletionInProgress(selectedProjectId, scope)
        )
          return;
        reconciled.current = key;
        setFailure(null);
        if (!ui.selectedEnvironmentId || ui.selectedEnvironmentId === selectedHomeId) {
          if (!ui.selectedEnvironmentId) {
            scope
              .store(filesPanelStore)
              .getState()
              .movePullRequestTabs(projectRootFilesTargetId(selectedProjectId), home.id);
          }
          ui.selectEnvironment(home.id);
        }
      })
      .catch((error: unknown) => {
        if (
          cancelled ||
          scope.disposed ||
          isProjectHomeDeletionInProgress(selectedProjectId, scope)
        )
          return;
        const message = errorText(error);
        setFailure({ key, message });
        toast.error("Could not open the project home", {
          description: message,
          action: { label: "Retry", onClick: retry },
        });
      });
    return () => {
      cancelled = true;
    };
  }, [
    selectedProjectId,
    projectPending,
    selectionKey,
    selectedEnvironmentId,
    selectedHomeId,
    checkoutPath,
    projectDeleting,
    homeDeleting,
    key,
    navigationOnly,
    retry,
    scope,
    startAllowed,
  ]);

  return { error: failure?.key === key ? failure.message : null, retry };
}

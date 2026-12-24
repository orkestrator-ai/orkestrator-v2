/**
 * The view the window's sidebar shows: the user's choice, except where the
 * full list stands in for it while the search's revealed project is
 * highlighted (`revealedProject.view`). Read this, not the stores' own
 * `grouping` and `environmentSortMode`, for what is on screen.
 */
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import type { SidebarView } from "./sidebar-grouping";

export function shownSidebarView(): SidebarView {
  const { revealedProject, grouping } = useMachineViewStore.getState();
  return {
    grouping: revealedProject?.view?.grouping ?? grouping,
    sortMode: revealedProject?.view?.sortMode ?? useUIChromeStore.getState().environmentSortMode,
  };
}

export function useShownSidebarView(): SidebarView {
  const grouping = useMachineViewStore(
    (state) => state.revealedProject?.view?.grouping ?? state.grouping,
  );
  const revealedSort = useMachineViewStore((state) => state.revealedProject?.view?.sortMode);
  const chosenSort = useUIChromeStore((state) => state.environmentSortMode);
  return { grouping, sortMode: revealedSort ?? chosenSort };
}

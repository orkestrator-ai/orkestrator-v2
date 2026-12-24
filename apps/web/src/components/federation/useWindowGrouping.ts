import { useMediaQuery } from "@/hooks/useMediaQuery";
import { windowGroupingFor, type WindowGrouping } from "@/lib/federation/window-grouping";
import { useShownSidebarView } from "@/lib/federation/shown-sidebar-view";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";

/**
 * How this window's sidebar groups machines' projects, for another node's
 * workspace shown in the window's tree (plan item 4005): its coordinator gate
 * reads it here (`windowGroupingFor`).
 */
export function useWindowGrouping(): WindowGrouping {
  const phoneLayout = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const { sortMode, grouping } = useShownSidebarView();
  return windowGroupingFor(sortMode, grouping, phoneLayout);
}

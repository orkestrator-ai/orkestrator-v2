/**
 * Tells `sidebar-view-sync.ts` what the user chose in the sidebar's sort menu.
 *
 * The setters of the window stores (`setGrouping`, `setEnvironmentSortMode`
 * and the rest) report here, with the value even when it is the one already
 * shown: a comparison of the stores could not tell a default the user asked
 * for from one never touched. A plain `setState` is not a choice and is not
 * saved, which is how the sync applies what the command node answers.
 */
import type { SidebarViewSettings } from "@orkestrator/protocol/sidebar-view-settings";

export type SidebarViewChoice = Partial<SidebarViewSettings>;

const listeners = new Set<(choice: SidebarViewChoice) => void>();

export function noteSidebarViewChoice(choice: SidebarViewChoice): void {
  for (const listener of listeners) listener(choice);
}

/** Follows the user's choices until the returned function is called. */
export function onSidebarViewChoice(listener: (choice: SidebarViewChoice) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

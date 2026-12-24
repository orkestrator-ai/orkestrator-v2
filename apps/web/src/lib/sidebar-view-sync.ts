/**
 * Keeps the choices of the sidebar's sort menu on the window's command node
 * (`get_sidebar_view_settings`), so a client that reconnects, or one whose own
 * storage was cleared, shows the list the way the user left it.
 *
 * The fields stay in the window stores that render them (`uiChromeStore`,
 * `machineViewStore`), whose localStorage copy is only what a start shows until
 * the node answers. A choice (`sidebar-view-choices.ts`) applies at once and
 * is then saved. It stays pending, over whatever the node answers, until a
 * save succeeds, so an answer that predates it, a dropped connection or a
 * reload (pending choices are kept in localStorage) never undoes it. Another
 * client's change arrives as the `sidebar-view-settings` hint.
 *
 * A command node without the commands keeps today's per-browser behaviour.
 */
import { useEffect } from "react";
import {
  SIDEBAR_VIEW_DEFAULTS,
  SIDEBAR_VIEW_FIELDS,
  normalizeSidebarViewSettings,
  type SidebarViewSettings,
  type SidebarViewSettingsSnapshot,
} from "@orkestrator/protocol/sidebar-view-settings";
import { incompatibilityOfAnyCommand } from "@orkestrator/protocol/contract/errors";
import { getSidebarViewSettings, updateSidebarViewSettings } from "@/lib/backend/client-state";
import { windowStorageKey } from "@/lib/desktop-storage-key";
import { createLogger, formatLogError } from "@/lib/logger";
import { onResourceChanged, onResourceResync, onViewSafetyCheck } from "@/lib/resource-sync";
import { onSidebarViewChoice, type SidebarViewChoice } from "@/lib/sidebar-view-choices";
import { useMachineViewStore } from "@/stores/machineViewStore";
import { useUIChromeStore } from "@/stores/uiChromeStore";

const log = createLogger("web.sidebar");

/** Set once this browser's own choices have been offered to its command node. */
export const SIDEBAR_VIEW_IMPORTED_KEY = "sidebar-view-imported";

/** The choices this browser made that its command node has not saved yet. */
export const SIDEBAR_VIEW_PENDING_KEY = "sidebar-view-pending";

/** Waits between retries of a failed exchange; after the last, the next reconnect retries. */
export const SIDEBAR_VIEW_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000];

function shownSettings(): SidebarViewSettings {
  const { environmentSortMode, projectSortOrder, activitySortOrder } = useUIChromeStore.getState();
  const { environmentOrdering, grouping } = useMachineViewStore.getState();
  return {
    environmentSortMode,
    projectSortOrder,
    activitySortOrder,
    environmentOrdering,
    grouping,
  };
}

function showSettings(next: SidebarViewSettings): void {
  const { environmentSortMode, projectSortOrder, activitySortOrder } = next;
  const { environmentOrdering, grouping } = next;
  useUIChromeStore.setState({ environmentSortMode, projectSortOrder, activitySortOrder });
  useMachineViewStore.setState({ environmentOrdering, grouping });
}

/** The fields of `next` that differ from `base`. */
function changes(next: SidebarViewSettings, base: SidebarViewSettings): SidebarViewChoice {
  return Object.fromEntries(
    SIDEBAR_VIEW_FIELDS.filter((field) => next[field] !== base[field]).map((field) => [
      field,
      next[field],
    ]),
  );
}

function hasFields(patch: SidebarViewChoice): boolean {
  return Object.keys(patch).length > 0;
}

/** `patch` without the fields that still hold the value `sent` saved. */
function withoutSaved(patch: SidebarViewChoice, sent: SidebarViewChoice): SidebarViewChoice {
  return Object.fromEntries(
    Object.entries(patch).filter(
      ([field, value]) => sent[field as keyof SidebarViewSettings] !== value,
    ),
  );
}

function readStoredPending(): SidebarViewChoice {
  try {
    const stored = localStorage.getItem(windowStorageKey(SIDEBAR_VIEW_PENDING_KEY));
    return normalizeSidebarViewSettings(JSON.parse(stored ?? "null"));
  } catch {
    return {};
  }
}

/**
 * Changes the stored record field by field: another tab of this browser may
 * have choices of its own in it.
 */
function updateStoredPending(update: (stored: SidebarViewChoice) => SidebarViewChoice): void {
  const key = windowStorageKey(SIDEBAR_VIEW_PENDING_KEY);
  const next = update(readStoredPending());
  try {
    if (hasFields(next)) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  } catch {
    // Full or off: the choices are still saved while this window is open.
  }
}

function alreadyImported(): boolean {
  try {
    return localStorage.getItem(windowStorageKey(SIDEBAR_VIEW_IMPORTED_KEY)) !== null;
  } catch {
    // No storage, so no choices of its own either.
    return true;
  }
}

function markImported(): void {
  try {
    localStorage.setItem(windowStorageKey(SIDEBAR_VIEW_IMPORTED_KEY), "1");
  } catch {
    // Full or off: the import is offered again and changes no stored choice.
  }
}

/** The non-default choices this browser kept before the node did; null once offered. */
function choicesToImport(shown: SidebarViewSettings): SidebarViewChoice | null {
  if (alreadyImported()) return null;
  // A stored Manual project order is left out: earlier builds wrote it as the
  // default, so it is no sign of a choice, and importing it would undo the
  // "Most recent" default on every client.
  const { projectSortOrder: _ambiguous, ...own } = changes(shown, SIDEBAR_VIEW_DEFAULTS);
  return own;
}

/** Follows the command node until the returned function is called. */
export function startSidebarViewSync(): () => void {
  let stopped = false;
  let pending = readStoredPending();
  let exchanging = false;
  let readRequested = false;
  let failures = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let toImport = choicesToImport(shownSettings());
  const stops: Array<() => void> = [];

  const adopt = (snapshot: SidebarViewSettingsSnapshot) => {
    const next = { ...SIDEBAR_VIEW_DEFAULTS, ...snapshot.settings, ...pending };
    if (hasFields(changes(next, shownSettings()))) showSettings(next);
  };

  /** Sends one command and applies its answer; false when the node had none to apply. */
  const exchangeOnce = async (): Promise<boolean> => {
    // Choices wait for the import, so they are saved over it.
    const importing = toImport && hasFields(toImport) ? toImport : null;
    const sent = importing ? {} : { ...pending };
    let answer: SidebarViewSettingsSnapshot | null;
    if (importing) answer = await updateSidebarViewSettings(importing, true);
    else if (hasFields(sent)) answer = await updateSidebarViewSettings(sent);
    else {
      readRequested = false;
      answer = await getSidebarViewSettings();
    }
    if (!answer) return false;
    // Saved, even when this window stopped following while it was.
    pending = withoutSaved(pending, sent);
    if (hasFields(sent)) updateStoredPending((stored) => withoutSaved(stored, sent));
    if (stopped) return false;
    failures = 0;
    if (toImport) {
      toImport = null;
      markImported();
    }
    adopt(answer);
    return true;
  };

  /**
   * Runs until nothing is left to import, save or read. One command at a time,
   * so an answer is never older than the one before it.
   */
  const exchange = async () => {
    if (exchanging || stopped) return;
    exchanging = true;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    try {
      while (readRequested || hasFields(pending) || (toImport && hasFields(toImport))) {
        if (!(await exchangeOnce())) break;
      }
    } catch (error) {
      if (stopped) return;
      if (incompatibilityOfAnyCommand(error)) {
        // Nothing to retry until the node is updated. The choices stay this
        // browser's own, and must not replace another client's by then.
        updateStoredPending(() => ({}));
        return;
      }
      readRequested = true;
      const delay = SIDEBAR_VIEW_RETRY_DELAYS_MS[failures];
      failures += 1;
      log.warn("view-settings.sync-failed", { failures, error: formatLogError(error) });
      if (delay !== undefined) retryTimer = setTimeout(() => void exchange(), delay);
    } finally {
      exchanging = false;
    }
  };

  const read = () => {
    readRequested = true;
    failures = 0;
    void exchange();
  };

  const noteChoice = (choice: SidebarViewChoice) => {
    pending = { ...pending, ...choice };
    updateStoredPending((stored) => ({ ...stored, ...choice }));
    failures = 0;
    // One menu choice can set both stores; they are saved together.
    queueMicrotask(() => void exchange());
  };

  stops.push(
    onSidebarViewChoice(noteChoice),
    onResourceChanged("sidebar-view-settings", read),
    // A reconnect replays missed hints; a reset, which cannot, names every
    // resource in turn, projects first. One of them is enough to read again.
    onResourceResync(({ resources }) => {
      if (!resources || resources.has("project")) read();
    }),
    onViewSafetyCheck(read),
  );
  read();

  return () => {
    if (stopped) return;
    stopped = true;
    if (retryTimer) clearTimeout(retryTimer);
    for (const stop of stops.splice(0)) stop();
  };
}

/** Mounted once, by the window's shell. */
export function useSidebarViewSync(): void {
  useEffect(() => startSidebarViewSync(), []);
}

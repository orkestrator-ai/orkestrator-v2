import { hasErrorCode } from "./contract/ipc-error.js";

/**
 * The pane layout compare-and-swap contract, shared by the backend that raises
 * a conflict and the renderer that has to recognise one.
 *
 * The renderer's whole rebase-and-retry path hangs off recognising this single
 * failure, and the error crosses a process boundary that only preserves
 * `Error.message`: Electron prefixes it with "Error invoking remote method
 * ...", and the gateway reduces it to `{ error: message }` over HTTP. Owning
 * the marker here means a reword cannot silently downgrade every conflict into
 * a hard save failure with the merge code still present but unreachable.
 */
export const PANE_LAYOUT_REVISION_CONFLICT_MARKER = "Pane layout revision conflict:";

/**
 * Shared wire-format versions. Keeping these beside the CAS contract prevents
 * the renderer and backend from accepting different pane-layout schemas.
 */
export const LEGACY_PANE_LAYOUT_VERSION = 1;
/** Last provider-specific native-tab schema, retained as a one-release read path. */
export const PROVIDER_NATIVE_PANE_LAYOUT_VERSION = 2;
export const PANE_LAYOUT_VERSION = 3;

/**
 * The most tabs one environment's layout may hold, counted by
 * {@link countTabsTowardLimit}. Every tab stays mounted while it is open, so
 * this bounds the renderer's per-environment cost. On macOS, ⌃1–9 select the
 * first nine tabs and ⌃0 selects the last. Elsewhere Ctrl+1–8 select the first
 * eight tabs and Ctrl+9 selects the last.
 */
export const MAX_TABS_PER_ENVIRONMENT = 20;

/** The fields of a persisted or renderer tab that decide whether it counts. */
export interface TabLimitTab {
  readonly id?: unknown;
  readonly type?: unknown;
  readonly embeddedIn?: unknown;
}

/**
 * How many of `tabs` count toward {@link MAX_TABS_PER_ENVIRONMENT}: the tabs a
 * tab bar shows. An agent embedded in a design canvas tab is shown as that
 * design's panel, so it is part of the design rather than a tab of its own.
 * Only one embedded tab per design present in `tabs` is free; an orphaned,
 * nested or second embedding still counts, so a layout no renderer normalized
 * holds at most twice the limit.
 */
export function countTabsTowardLimit(tabs: Iterable<TabLimitTab>): number {
  const list = Array.from(tabs);
  const hosts = new Set<unknown>();
  for (const tab of list) if (tab.type === "design-canvas") hosts.add(tab.id);
  const claimed = new Set<unknown>();
  let count = 0;
  for (const tab of list) {
    const host = tab.embeddedIn;
    if (
      typeof host === "string" &&
      tab.type !== "design-canvas" &&
      hosts.has(host) &&
      !claimed.has(host)
    ) {
      claimed.add(host);
      continue;
    }
    count += 1;
  }
  return count;
}

/**
 * Whether `candidate` can join `tabs` without going over the limit. A tab
 * opened straight into a design that has no agent yet (`embeddedIn` naming a
 * design in `tabs`) adds nothing to the count, so it fits even at the limit.
 */
export function hasRoomForTab(
  tabs: Iterable<TabLimitTab>,
  candidate: TabLimitTab = {},
  maxTabs: number = MAX_TABS_PER_ENVIRONMENT,
): boolean {
  return countTabsTowardLimit([...tabs, candidate]) <= maxTabs;
}

export const PANE_LAYOUT_UNSUPPORTED_VERSION_MARKER = "Unsupported pane layout version:";

export function paneLayoutUnsupportedVersionMessage(version: number): string {
  return `${PANE_LAYOUT_UNSUPPORTED_VERSION_MARKER} ${version}`;
}

export function isPaneLayoutUnsupportedVersion(error: unknown): boolean {
  return error instanceof Error && error.message.includes(PANE_LAYOUT_UNSUPPORTED_VERSION_MARKER);
}

export function paneLayoutRevisionConflictMessage(
  expectedRevision: number,
  currentRevision: number,
): string {
  return `${PANE_LAYOUT_REVISION_CONFLICT_MARKER} expected ${expectedRevision}, current ${currentRevision}`;
}

/**
 * Recognises a conflict on the renderer side.
 *
 * The backend throws it with the registered code `pane-layout-revision-conflict`
 * (`contract/ipc-error.ts`), which decides when present, from any transport.
 * Without a code (an older backend) the marker is matched with `includes`
 * rather than `startsWith`, because the transport is allowed to prepend its
 * own framing, and on the marker alone so the revision numbers stay free to
 * change.
 */
export function isPaneLayoutRevisionConflict(error: unknown): boolean {
  return (
    error instanceof Error &&
    hasErrorCode(error, "pane-layout-revision-conflict", PANE_LAYOUT_REVISION_CONFLICT_MARKER)
  );
}

/**
 * The id of a build pipeline's key information tab (`view` absent) or its
 * notes tab (`view: "notes"`). Every client and the backend derive it the same
 * way, so a tab two of them open for the same pipeline and view merges into
 * one tab instead of two.
 */
export function keyInformationTabId(
  environmentId: string,
  pipelineId: string,
  view?: "notes",
): string {
  return `key-information:${JSON.stringify([environmentId, pipelineId, view ?? "information"])}`;
}

/**
 * `open_environment` (ui-performance 3004, PL-5): an environment's pane layout
 * and a seed for the tab its saved layout focuses, in one read.
 *
 * A first visit used to paint the focused terminal only after its own chain
 * of reads: create or attach the session, open its output stream, then read
 * the state snapshot. Over a slow link each step costs a round trip and waits
 * behind the rest of the first visit's reads. This read returns the snapshot
 * that chain ends with, so the window can paint it at once; the terminal's
 * own attachment still runs and resumes from the snapshot's cursor.
 *
 * It is a read. It never creates, starts or adopts a session, never resizes,
 * and only the focused agent may read its already resident provider. The
 * terminal snapshot comes from the backend’s own terminal history.
 */
import { isNativeAgentTabData } from "@orkestrator/protocol/native-agent";
import type { AgentPlatform } from "@orkestrator/protocol/agent-platforms";
import type { ArgsOf, ResultOf } from "@orkestrator/protocol/contract/command";
import type { openEnvironmentCommand } from "@orkestrator/protocol/contract/domains/native-sessions";
import type { CommandContext, CommandInvocation } from "./context.js";
import type { RegistryDependencies } from "./registry-types.js";
import { stableTerminalKey } from "./terminal.js";
import type { PersistedPaneLayout } from "../models.js";

type OpenEnvironmentArgs = ArgsOf<typeof openEnvironmentCommand>;
type OpenEnvironmentResult = ResultOf<typeof openEnvironmentCommand>;
type FocusedSeed = OpenEnvironmentResult["focused"];

/** The tab types whose seed is a terminal state snapshot. */
const TERMINAL_SEED_TAB_TYPES: ReadonlySet<string> = new Set(["plain"]);

interface LayoutTab {
  id: string;
  type: string | null;
  agent?: AgentPlatform;
  environmentId?: string;
}

interface LayoutLeaf {
  id: string;
  activeTabId: string | null;
  tabs: LayoutTab[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The layout's leaves in layout order; anything malformed is skipped. */
function leavesOf(root: unknown, depth = 0, leaves: LayoutLeaf[] = []): LayoutLeaf[] {
  if (!isRecord(root) || depth > 32) return leaves;
  if (root.kind === "leaf") {
    if (typeof root.id !== "string") return leaves;
    const tabs: LayoutTab[] = [];
    for (const tab of Array.isArray(root.tabs) ? root.tabs : []) {
      if (!isRecord(tab) || typeof tab.id !== "string") continue;
      const type = typeof tab.type === "string" ? tab.type : null;
      const data = tab.nativeAgentData;
      if (type === "agent-native" && isNativeAgentTabData(data) && data.platform) {
        tabs.push({ id: tab.id, type, agent: data.platform, environmentId: data.environmentId });
      } else {
        tabs.push({ id: tab.id, type });
      }
    }
    leaves.push({
      id: root.id,
      activeTabId: typeof root.activeTabId === "string" ? root.activeTabId : null,
      tabs,
    });
    return leaves;
  }
  if (Array.isArray(root.children)) {
    for (const child of root.children) leavesOf(child, depth + 1, leaves);
  }
  return leaves;
}

/**
 * The tab a saved layout focuses: the active tab of its active pane, else the
 * active tab of the first pane (in layout order) whose active tab exists.
 * Null for no layout, or a layout with no valid active tab.
 */
export function focusedTabOf(layout: Pick<PersistedPaneLayout, "activePaneId" | "root"> | null) {
  if (!layout) return null;
  const leaves = leavesOf(layout.root);
  const activeTab = (leaf: LayoutLeaf | undefined) =>
    leaf?.tabs.find((tab) => tab.id === leaf.activeTabId) ?? null;
  const focusedLeaf = leaves.find((leaf) => leaf.id === layout.activePaneId);
  const focused = activeTab(focusedLeaf);
  if (focused) return focused;
  for (const leaf of leaves) {
    const tab = activeTab(leaf);
    if (tab) return tab;
  }
  return null;
}

/**
 * A plain terminal tab's seed: its stable session's state snapshot, when the
 * backend already holds that session. A tab with no session yet, or whose
 * snapshot is unavailable, has no seed: the window's own reads create it.
 */
async function terminalSeed(
  context: CommandContext,
  environmentId: string,
  tabId: string,
): Promise<FocusedSeed> {
  const environment = await context.storage.getEnvironment(environmentId);
  if (!environment) return { kind: "none" };
  const kind = environment.environmentType === "local" ? "local" : "container";
  const key = stableTerminalKey(kind, environmentId, tabId);
  if (!key) return { kind: "none" };
  const { terminals } = context.runtime;
  // Read without pruning (`existingStableSession` would drop a stale key).
  const sessionId = terminals.sessionIdForStableKey(key);
  if (!sessionId || !(terminals.sessionConfig(sessionId) || terminals.hasProcess(sessionId))) {
    return { kind: "none" };
  }
  const snapshot = await terminals.history.stateSnapshot(sessionId).catch(() => null);
  if (!snapshot) return { kind: "none" };
  return { kind: "terminal", terminal: { sessionId, snapshot } };
}

export async function openEnvironment(
  args: OpenEnvironmentArgs,
  context: CommandContext,
  conditionalManifestSnapshot: RegistryDependencies["conditionalManifestSnapshot"],
  invocation?: CommandInvocation,
): Promise<OpenEnvironmentResult> {
  const { environmentId } = args;
  const { storage } = context;
  let saved: PersistedPaneLayout | null = null;
  const loadLayout = async () => (saved = await storage.getPaneLayout(environmentId));
  let layout: Awaited<ReturnType<typeof conditionalManifestSnapshot<PersistedPaneLayout | null>>> =
    null;
  if (args.omitLayout) {
    await loadLayout();
  } else {
    layout = await conditionalManifestSnapshot(args, storage, "pane-layout", loadLayout);
    if (layout && "status" in layout && layout.status === "unchanged") {
      await loadLayout();
      // The unchanged response refers to the client's cached layout. Suppress
      // focus if the layout read could have observed a later commit.
      if ((await storage.getResourceSnapshotRevision("pane-layout")) !== layout.revision) {
        saved = null;
      }
    }
  }
  const snapshot = saved as PersistedPaneLayout | null;
  const focused = focusedTabOf(snapshot);
  if (
    snapshot &&
    focused?.agent &&
    focused.environmentId === environmentId &&
    context.nativeAgents
  ) {
    const views = await context.nativeAgents
      .readAgentSeed({
        environmentId,
        agent: focused.agent,
        logicalSessionKey: `env-${environmentId}:${focused.id}`,
        ...(invocation?.domain === "native-sessions" &&
        (invocation.version ?? 0) >= 9 &&
        args.firstWindow
          ? { firstWindow: true as const }
          : {}),
      })
      .catch(() => null);
    if (views)
      return {
        layout: layout as OpenEnvironmentResult["layout"],
        focusedTabId: focused.id,
        focused: {
          kind: "agent",
          layoutRevision: snapshot.revision,
          ...views,
        } as FocusedSeed,
      };
  }
  const seed: FocusedSeed =
    focused && focused.type !== null && TERMINAL_SEED_TAB_TYPES.has(focused.type)
      ? await terminalSeed(context, environmentId, focused.id)
      : { kind: "none" };
  return {
    layout: layout as OpenEnvironmentResult["layout"],
    focusedTabId: focused?.id ?? null,
    focused: seed,
  };
}

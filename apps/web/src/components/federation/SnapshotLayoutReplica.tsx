import {
  Bot,
  Eye,
  FileCode,
  FileText,
  GitPullRequest,
  Globe2,
  Hammer,
  Network,
  Paintbrush,
  Terminal as TerminalIcon,
  WandSparkles,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { AGENT_PLATFORM_LABELS } from "@orkestrator/protocol/agent-platforms";
import { MOBILE_SHELL_MEDIA_QUERY } from "@/lib/mobile-shell";
import {
  MOBILE_PANE_SWITCHER_ROW_CLASS,
  mobilePaneOptionClass,
  selectMobilePaneId,
} from "@/components/pane-layout/MobilePaneSwitcher";
import {
  TabLaunchShimmer,
  type TabShimmerSurface,
} from "@/components/pane-layout/TabLaunchShimmer";
import { TAB_ICON_CLASS, TAB_STRIP_CLASS, TabShell } from "@/components/pane-layout/TabShell";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import {
  replicaLeaves,
  type ReplicaPaneNode,
  type SnapshotLayoutReplicaModel,
} from "@/lib/node-scope/snapshot-layout";
import type { SnapshotPaneTab } from "@/lib/node-scope/snapshot-store";
import { SnapshotStaleMarker } from "./SnapshotStaleMarker";

type TabKind = SnapshotPaneTab["type"];

/** A generic label per tab type: the replica never shows a tab's own title (Decision 1). */
const TAB_LABELS: Record<TabKind, string> = {
  plain: "Terminal",
  root: "ROOT",
  claude: "Claude",
  opencode: "OpenCode",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  pi: "Pi",
  antigravity: "Antigravity",
  "claude-tmux": "Claude",
  "claude-build": "Build",
  "agent-native": "Agent",
  "auto-pipeline": "Auto-pipeline",
  browser: "Browser",
  "design-canvas": "Design",
  "graph-designer": "Graphs",
  "graph-run": "Graph run",
  file: "File",
  "key-information": "Key information",
  "multi-review": "Multi Review",
  "pull-request": "Pull request",
};

const TAB_ICONS: Partial<Record<TabKind, LucideIcon>> = {
  "agent-native": Bot,
  "auto-pipeline": WandSparkles,
  browser: Globe2,
  "claude-build": Hammer,
  "design-canvas": Paintbrush,
  file: FileCode,
  "graph-designer": Network,
  "graph-run": Workflow,
  "key-information": FileText,
  "multi-review": Eye,
  "pull-request": GitPullRequest,
};

/** The placeholder a tab of this type shows while its view loads (item 1001's shapes). */
function shimmerSurface(type: TabKind): TabShimmerSurface {
  switch (type) {
    case "plain":
    case "root":
    case "claude":
    case "opencode":
    case "codex":
    case "cursor":
    case "grok":
    case "pi":
    case "antigravity":
      return "terminal";
    case "agent-native":
    case "claude-tmux":
      return "agent";
    case "file":
      return "file";
    case "browser":
      return "browser";
    case "graph-designer":
    case "graph-run":
      return "graph";
    default:
      return "page";
  }
}

export function replicaTabLabel(tab: SnapshotPaneTab, ordinal: number): string {
  const label =
    tab.type === "agent-native" && tab.platform
      ? AGENT_PLATFORM_LABELS[tab.platform].split(" ")[0]!
      : TAB_LABELS[tab.type];
  return `${label} ${ordinal}`;
}

/** One tab, drawn with the real tab chrome but no role, focus or handler. */
function ReplicaTab({
  tab,
  ordinal,
  isActive,
}: {
  tab: SnapshotPaneTab;
  ordinal: number;
  isActive: boolean;
}) {
  const Icon = TAB_ICONS[tab.type] ?? TerminalIcon;
  return (
    <TabShell isActive={isActive} data-replica-tab="" className="cursor-default">
      <Icon className={TAB_ICON_CLASS} aria-hidden="true" />
      <span className="max-w-[120px] truncate">{replicaTabLabel(tab, ordinal)}</span>
      {/* The real tab's close control, reserved so each tab keeps its width. */}
      <span
        aria-hidden="true"
        className="ml-1 flex h-7 w-7 items-center justify-center md:h-auto md:w-auto"
      >
        <span className="h-3 w-3" />
      </span>
    </TabShell>
  );
}

function ReplicaLeaf({
  leaf,
  firstOrdinal,
}: {
  leaf: Extract<ReplicaPaneNode, { kind: "leaf" }>;
  firstOrdinal: number;
}) {
  const active = leaf.active === null ? null : leaf.tabs[leaf.active];
  return (
    <div
      data-replica-pane=""
      className="relative flex h-full w-full flex-col overflow-hidden bg-background"
    >
      {leaf.tabs.length > 0 && (
        <div data-replica-tab-strip="" className={TAB_STRIP_CLASS}>
          {leaf.tabs.map((tab, index) => (
            <ReplicaTab
              key={index}
              tab={tab}
              ordinal={firstOrdinal + index}
              isActive={index === leaf.active}
            />
          ))}
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {active ? <TabLaunchShimmer surface={shimmerSurface(active.type)} /> : null}
      </div>
    </div>
  );
}

/** The split's two panels, sized as `react-resizable-panels` sizes them, with its 1 px divider. */
function ReplicaNode({
  node,
  ordinals,
}: {
  node: ReplicaPaneNode;
  ordinals: ReadonlyMap<string, number>;
}) {
  if (node.kind === "leaf")
    return <ReplicaLeaf leaf={node} firstOrdinal={ordinals.get(node.id) ?? 1} />;
  const row = node.direction === "horizontal";
  return (
    <div
      className="flex h-full w-full overflow-hidden"
      style={{ flexDirection: row ? "row" : "column" }}
    >
      <div
        data-replica-panel=""
        className="min-h-0 min-w-0 overflow-hidden"
        style={{ flex: `${node.sizes[0]} 1 0px` }}
      >
        <ReplicaNode node={node.children[0]} ordinals={ordinals} />
      </div>
      <div
        className="relative shrink-0 bg-zinc-900 after:absolute after:bg-divider"
        style={row ? { width: "1px", height: "100%" } : { height: "1px", width: "100%" }}
      />
      <div
        data-replica-panel=""
        className="min-h-0 min-w-0 overflow-hidden"
        style={{ flex: `${node.sizes[1]} 1 0px` }}
      >
        <ReplicaNode node={node.children[1]} ordinals={ordinals} />
      </div>
    </div>
  );
}

/**
 * The selected environment's tab bar and panes as this window last saw them
 * (plan item 3003, LA-6), drawn from the snapshot while the workspace waits
 * for its first authoritative read, so the live tabs then appear in place
 * rather than replacing a list of project cards. It is a picture, not a
 * view: the drawn part is `inert` and hidden from assistive technology,
 * nothing in it has a role, focus or handler, and no real tab component
 * mounts. Labels are generic ("Claude 1", "Terminal 2"); the snapshot holds
 * no tab title. The outer elements repeat the live workspace's own
 * (`WorkspaceContent`, `TerminalContainer`, `PaneTree`), so the tab strips
 * and panes sit where the live ones will.
 */
export function SnapshotLayoutReplica({
  model,
  savedAt,
  phase,
  now,
}: {
  model: SnapshotLayoutReplicaModel;
  savedAt: number;
  phase: "connecting" | "refreshing";
  now?: Date;
}) {
  const isMobile = useMediaQuery(MOBILE_SHELL_MEDIA_QUERY);
  const leaves = replicaLeaves(model.root);
  const ordinals = new Map<string, number>();
  let next = 1;
  for (const leaf of leaves) {
    ordinals.set(leaf.id, next);
    next += leaf.tabs.length;
  }
  // Below the breakpoint the live layout shows one pane at a time.
  const mobilePaneId =
    isMobile && model.root.kind === "split"
      ? selectMobilePaneId(leaves, model.layout.activePaneId)
      : undefined;
  const root = leaves.find((leaf) => leaf.id === mobilePaneId) ?? model.root;
  return (
    <div
      data-testid="snapshot-layout-replica"
      aria-busy="true"
      aria-label={`${model.environment.name}, last saved layout`}
      className="relative h-full bg-background"
    >
      <div inert aria-hidden="true" className="absolute inset-0 z-10 bg-background">
        <div className="relative flex h-full min-h-0 flex-col bg-background">
          {mobilePaneId && (
            <div className={MOBILE_PANE_SWITCHER_ROW_CLASS} data-replica-pane-switcher="">
              {leaves.map((leaf, index) => {
                const tab = leaf.active === null ? undefined : leaf.tabs[leaf.active];
                const ordinal = (ordinals.get(leaf.id) ?? 1) + (leaf.active ?? 0);
                return (
                  <span
                    key={leaf.id}
                    className={`inline-flex items-center whitespace-nowrap ${mobilePaneOptionClass(leaf.id === mobilePaneId)}`}
                  >
                    {index + 1}. {tab ? replicaTabLabel(tab, ordinal) : "Pane"}
                  </span>
                );
              })}
            </div>
          )}
          <div className="relative min-h-0 flex-1 overflow-hidden bg-background">
            <ReplicaNode node={root} ordinals={ordinals} />
          </div>
        </div>
      </div>
      <div className="pointer-events-none absolute bottom-3 right-3 z-20">
        <SnapshotStaleMarker savedAt={savedAt} phase={phase} now={now} />
      </div>
    </div>
  );
}

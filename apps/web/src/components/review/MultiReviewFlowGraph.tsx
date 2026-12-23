import {
  Clock3,
  FlaskConical,
  GitMerge,
  GitPullRequest,
  Wrench,
  type LucideIcon,
} from "lucide-react";
import { useUIChromeStore } from "@/stores/uiChromeStore";
import {
  FlowGraph,
  type FlowGraphEdge,
  type FlowNodeModel,
  type FlowStackStage,
} from "@/components/flow-graph/FlowGraph";
import { flowNodeHeight, summarizeFlowEdges } from "@/components/flow-graph/flow-graph-model";
import { multiReviewFlowLayout, type MultiReviewFlowEdges } from "./multi-review-flow";

export type MultiReviewFlowNodeKind =
  "package" | "reviewer" | "consolidation" | "fix" | "test" | "pr";

/** Everything one node shows, plus how it opens and what its context menu holds. */
export interface MultiReviewFlowNodeModel extends FlowNodeModel {
  kind: MultiReviewFlowNodeKind;
}

const IDLE_ICON: Partial<Record<MultiReviewFlowNodeKind, LucideIcon>> = {
  reviewer: Clock3,
  consolidation: GitMerge,
  fix: Wrench,
  test: FlaskConical,
  pr: GitPullRequest,
};

export interface MultiReviewFlowGraphProps {
  packageNode: MultiReviewFlowNodeModel;
  reviewerNodes: MultiReviewFlowNodeModel[];
  consolidationNode: MultiReviewFlowNodeModel;
  addressFindingsNode: MultiReviewFlowNodeModel;
  /** Only in a review that tests after its fixes. */
  testNode?: MultiReviewFlowNodeModel;
  prNode: MultiReviewFlowNodeModel;
  edges: MultiReviewFlowEdges;
  reviewLabel: string;
  /** The reviewer progress in full, for the review column's tooltip. */
  reviewTitle?: string;
  selectedId: string;
  onSelect: (id: string) => void;
  /** The inspector panel the nodes control. */
  panelId: string;
  /** Keys the remembered zoom and pan: the workflow id. */
  viewKey: string;
  /** Forces a layout; otherwise the measured width decides. */
  layout?: "graph" | "stacked";
  /**
   * What fullscreen covers: a positioned element, the Multi Review tab. The
   * graph is portaled into it, since an `@container` ancestor would confine a
   * fixed overlay to itself. Without one, fullscreen covers the window.
   */
  fullscreenContainer?: HTMLElement | null;
  /** Hidden tabs must not consume keyboard events from another pane. */
  isActive?: boolean;
}

/**
 * The Multi Review pipeline as a left-to-right graph: package, the reviewer
 * panel stacked in one column, consolidation, Address Findings, the tests when
 * the review runs them after its fixes, then the pull request. The
 * drawing, zoom, pan and stacking are the shared {@link FlowGraph}'s; this
 * places the columns and says which edges join them.
 */
export function MultiReviewFlowGraph({
  packageNode,
  reviewerNodes,
  consolidationNode,
  addressFindingsNode,
  testNode,
  prNode,
  edges,
  reviewLabel,
  reviewTitle,
  selectedId,
  onSelect,
  panelId,
  viewKey,
  layout,
  fullscreenContainer,
  isActive = true,
}: MultiReviewFlowGraphProps) {
  // The height dragged with the divider, shared by every Multi Review.
  const storedHeight = useUIChromeStore((state) => state.multiReviewGraphHeight);
  const setStoredHeight = useUIChromeStore((state) => state.setMultiReviewGraphHeight);
  const nodes = [
    packageNode,
    ...reviewerNodes,
    consolidationNode,
    addressFindingsNode,
    ...(testNode ? [testNode] : []),
    prNode,
  ].map(withIdleIcon);
  const [packageView, ...rest] = nodes;
  const reviewerViews = rest.slice(0, reviewerNodes.length);
  const [consolidationView, addressFindingsView] = rest.slice(reviewerNodes.length);
  const testView = testNode ? nodes.at(-2) : undefined;
  const prView = nodes.at(-1);
  // A clean report skips the Fix column, into the tests or else the PR.
  const bypassesFix = edges.prSource === "consolidation";
  const afterFix = testNode
    ? { id: "into-test", to: testNode.id, state: edges.intoTest ?? "pending" }
    : { id: "into-pr", to: prNode.id, state: edges.intoPr };

  const graphEdges: FlowGraphEdge[] = [];
  reviewerNodes.forEach((node, index) => {
    graphEdges.push(
      {
        id: `into-reviewer-${index}`,
        from: packageNode.id,
        to: node.id,
        state: edges.intoReviewers[index] ?? "pending",
      },
      {
        id: `into-consolidation-${index}`,
        from: node.id,
        to: consolidationNode.id,
        state: edges.intoConsolidation[index] ?? "pending",
      },
    );
  });
  graphEdges.push(
    {
      id: "into-fix",
      from: consolidationNode.id,
      to: addressFindingsNode.id,
      state: edges.intoAddressFindings,
    },
    bypassesFix
      ? { ...afterFix, from: consolidationNode.id, source: "consolidation", route: "bypass" }
      : { ...afterFix, from: addressFindingsNode.id, source: edges.prSource ?? "fix" },
    ...(testNode
      ? [{ id: "into-pr", from: testNode.id, to: prNode.id, state: edges.intoPr, source: "test" }]
      : []),
  );

  const stages: FlowStackStage[] = [
    { key: "prepare", label: "Prepare", nodes: [packageView!] },
    {
      key: "review",
      label: reviewLabel,
      title: reviewTitle,
      nodes: reviewerViews,
      edgeIn: { id: "into-reviewers", state: summarizeFlowEdges(edges.intoReviewers) },
    },
    {
      key: "consolidate",
      label: "Consolidate",
      nodes: [consolidationView!],
      edgeIn: { id: "into-consolidation", state: summarizeFlowEdges(edges.intoConsolidation) },
    },
    {
      key: "fix",
      label: "Address Findings",
      nodes: [addressFindingsView!],
      edgeIn: { id: "into-fix", state: edges.intoAddressFindings },
      ...(bypassesFix
        ? { bypass: { id: afterFix.id, source: "consolidation", state: afterFix.state } }
        : {}),
    },
    ...(testView
      ? [
          {
            key: "test",
            label: "Test",
            nodes: [testView],
            edgeIn: { id: "into-test", state: afterFix.state },
          },
        ]
      : []),
    {
      key: "pr",
      label: "PR",
      nodes: [prView!],
      edgeIn: { id: "into-pr", state: edges.intoPr },
    },
  ];

  return (
    <FlowGraph
      nodes={nodes}
      layout={(width) => {
        const geometry = multiReviewFlowLayout({
          width,
          reviewerCount: reviewerNodes.length,
          packageHasChips: Boolean(packageNode.validation?.length),
          hasTestStep: testNode !== undefined,
          nodeHeights: {
            package: flowNodeHeight(packageView!),
            reviewers: reviewerViews.map(flowNodeHeight),
            consolidation: flowNodeHeight(consolidationView!),
            fix: flowNodeHeight(addressFindingsView!),
            ...(testView ? { test: flowNodeHeight(testView) } : {}),
            pr: flowNodeHeight(prView!),
          },
        });
        const rects = new Map([
          [packageNode.id, geometry.package],
          ...reviewerNodes.map((node, index) => [node.id, geometry.reviewers[index]!] as const),
          [consolidationNode.id, geometry.consolidation],
          [addressFindingsNode.id, geometry.fix],
          ...(testNode && geometry.test ? [[testNode.id, geometry.test] as const] : []),
          [prNode.id, geometry.pr],
        ]);
        return {
          width: geometry.width,
          height: geometry.height,
          rects,
          labels: [
            { key: "prepare", x: geometry.columns.prepare, text: "Prepare" },
            { key: "review", x: geometry.columns.review, text: reviewLabel, title: reviewTitle },
            { key: "consolidate", x: geometry.columns.consolidate, text: "Consolidate" },
            { key: "fix", x: geometry.columns.fix, text: "Address Findings" },
            ...(geometry.columns.test !== undefined
              ? [{ key: "test", x: geometry.columns.test, text: "Test" }]
              : []),
            { key: "pr", x: geometry.columns.pr, text: "PR" },
          ],
        };
      }}
      edges={graphEdges}
      ports={[
        { nodeId: packageNode.id, side: "out" },
        { nodeId: consolidationNode.id, side: "in" },
        { nodeId: addressFindingsNode.id, side: "in" },
        ...(testNode ? [{ nodeId: testNode.id, side: "in" as const }] : []),
        { nodeId: prNode.id, side: "in" },
      ]}
      stages={stages}
      selectedId={selectedId}
      onSelect={onSelect}
      panelId={panelId}
      viewKey={viewKey}
      ariaLabel="Multi Review pipeline"
      testIdPrefix="multi-review"
      // Multi Review keeps the joined excerpt its graph has always shown.
      errorFace="joined"
      storedHeight={storedHeight}
      onStoredHeightChange={setStoredHeight}
      layoutMode={layout}
      fullscreenContainer={fullscreenContainer}
      isActive={isActive}
    />
  );
}

export function withIdleIcon(node: MultiReviewFlowNodeModel): MultiReviewFlowNodeModel {
  const idleIcon = IDLE_ICON[node.kind];
  return idleIcon && !node.idleIcon ? { ...node, idleIcon } : node;
}

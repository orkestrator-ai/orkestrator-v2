/**
 * The Multi Review template in the order that validates before the reviewers:
 * prepare, validate and seal, review, consolidate, Address Findings, pull
 * request. A project chooses it with `pipelineTestOrder: "before-review"`, and
 * a Multi Review on the graph runtime then runs this template
 * (`apps/backend/src/core/review/graph-template.ts`). The built-in the
 * designer shows describes the default order (`multi-review.ts`).
 * Browser-safe.
 */
import { MULTI_REVIEW_MAX_REVIEWERS } from "../../multi-review.js";
import type { GraphTemplateV1 } from "../template-model.js";
import {
  MULTI_REVIEW_PANEL_NODES,
  MULTI_REVIEW_PARAMETERS,
  MULTI_REVIEW_ROLES,
  MULTI_REVIEW_TARGET_INPUT,
} from "./multi-review-parts.js";
import {
  edge,
  GRAPH_BUILT_IN_TEMPLATE_REVISION,
  paramIsTrue,
  port,
  reviewReportHasFindings,
  target,
} from "./support.js";

export function multiReviewValidateFirstTemplate(): GraphTemplateV1 {
  return {
    format: "orkestrator.graph",
    formatVersion: 1,
    id: "multi-review",
    revision: GRAPH_BUILT_IN_TEMPLATE_REVISION,
    name: "Multi Review",
    description:
      "Prepare and seal one review package, review it with a panel of read-only reviewers, consolidate their reports citing every source finding, then optionally address the findings and open a pull request. Runs on the Multi Review engine.",
    engine: "multi-review",
    parameters: structuredClone(MULTI_REVIEW_PARAMETERS),
    roles: structuredClone(MULTI_REVIEW_ROLES),
    inputs: structuredClone(MULTI_REVIEW_TARGET_INPUT),
    outputs: [
      {
        name: "report",
        type: "review-report@1",
        label: "Consolidated report",
        from: port("consolidate", "report"),
      },
      {
        name: "pr",
        type: "pr-result@1",
        label: "Pull request",
        required: false,
        from: port("pr", "pr"),
      },
      // The branch the review ends on, for a parent that inlines Multi Review
      // and ships it itself (item 402): exactly one of the two arrives, on
      // exclusive outlets, like the two producers into `describe-pr.code`.
      {
        name: "clean",
        type: "workspace@1",
        label: "Reviewed branch (clean)",
        description: "The reviewed branch, when the consolidated report has no findings.",
        required: false,
        from: port("has-findings", "code", "clean"),
      },
      {
        name: "fixed",
        type: "workspace@1",
        label: "Fixed branch",
        description: "Address Findings's commit, when an Address Findings run ran and completed.",
        required: false,
        from: port("address-findings-complete", "code", "complete"),
      },
    ],
    workspace: { kind: "environment" },
    nodes: [
      {
        id: "plan",
        kind: "agent",
        label: "Prepare review package",
        description:
          "Commits relevant safe changes, then submits the validation plan for the committed HEAD. A writable build-mode turn.",
        role: "preparer",
        capabilities: { profile: "builder" },
        workspaceAccess: "write",
        prompt: { builtIn: "review-package-preparation" },
        inputs: [{ name: "code", type: "workspace@1" }],
        outputs: [
          { name: "plan", type: "validation-plan@2" },
          { name: "code", type: "workspace@1" },
        ],
      },
      {
        id: "package",
        kind: "system",
        label: "Validate and seal",
        description:
          "The environment runs the plan's commands once, then seals one immutable, hash-verified review package every reviewer shares.",
        action: "run-validation-and-seal",
        inputs: [
          { name: "plan", type: "validation-plan@2" },
          { name: "code", type: "workspace@1" },
        ],
        outputs: [{ name: "package", type: "review-package@2" }],
      },
      ...structuredClone(MULTI_REVIEW_PANEL_NODES),
      {
        id: "has-findings",
        kind: "gate",
        label: "Findings?",
        inputs: [
          { name: "report", type: "review-report@1" },
          { name: "code", type: "workspace@1" },
        ],
        branches: [
          { to: "findings", when: reviewReportHasFindings("report"), label: "Issues or gaps" },
        ],
        otherwise: "clean",
      },
      {
        id: "address-findings",
        kind: "agent",
        label: "Address Findings",
        description:
          "Today an ordinary interactive Address Findings tab that the user can talk to; it ends when its handoff turn finishes on its own. Here it submits an Address Findings result.",
        role: "addresser",
        when: paramIsTrue("autoAddressFindings"),
        capabilities: { profile: "builder" },
        workspaceAccess: "write",
        askHuman: true,
        prompt: { builtIn: "address-findings" },
        inputs: [
          { name: "report", type: "review-report@1", render: "json-frame" },
          { name: "package", type: "review-package@2", render: "file" },
          { name: "code", type: "workspace@1" },
        ],
        outputs: [
          { name: "result", type: "address-findings-result@2" },
          { name: "code", type: "workspace@1" },
        ],
      },
      {
        id: "address-findings-complete",
        kind: "gate",
        label: "Address Findings complete?",
        description: "Only proof that Address Findings completed queues the pull request.",
        inputs: [
          { name: "result", type: "address-findings-result@2" },
          { name: "code", type: "workspace@1" },
        ],
        branches: [
          {
            to: "complete",
            when: { path: "result.complete", op: "eq", value: true },
            label: "Complete",
          },
        ],
      },
      {
        id: "describe-pr",
        kind: "agent",
        label: "Describe pull request",
        description:
          "Writes the title and body. Today's PR agent also pushes and opens the pull request; agent nodes may not (D12), so the next node does.",
        role: "describer",
        when: paramIsTrue("autoPr"),
        capabilities: { profile: "reviewer" },
        workspaceAccess: "read",
        prompt: { builtIn: "pull-request-description" },
        inputs: [{ name: "code", type: "workspace@1" }],
        outputs: [{ name: "description", type: "pr-description@1" }],
      },
      {
        id: "pr",
        kind: "system",
        label: "Open pull request",
        description:
          "Pushes, then opens the pull request against the reviewed target branch. Skipped today when the environment already has one.",
        action: "open-pull-request",
        when: paramIsTrue("autoPr"),
        inputs: [
          { name: "code", type: "workspace@1" },
          { name: "description", type: "pr-description@1" },
        ],
        outputs: [{ name: "pr", type: "pr-result@1" }],
      },
    ],
    edges: [
      edge("target-plan", { input: "target" }, target("plan", "code")),
      edge("plan-package-plan", port("plan", "plan"), target("package", "plan")),
      edge("plan-package-code", port("plan", "code"), target("package", "code")),
      edge("package-review", port("package", "package"), target("review", "package")),
      edge("package-consolidate", port("package", "package"), target("consolidate", "package")),
      edge(
        "package-address-findings",
        port("package", "package"),
        target("address-findings", "package"),
      ),
      edge("review-consolidate", port("review", "report"), target("consolidate", "reports")),
      edge("consolidate-gate", port("consolidate", "report"), target("has-findings", "report")),
      edge("plan-gate", port("plan", "code"), target("has-findings", "code")),
      edge(
        "findings-address-findings-report",
        port("has-findings", "report", "findings"),
        target("address-findings", "report"),
      ),
      edge(
        "findings-address-findings-code",
        port("has-findings", "code", "findings"),
        target("address-findings", "code"),
      ),
      edge(
        "address-findings-complete-result",
        port("address-findings", "result"),
        target("address-findings-complete", "result"),
      ),
      edge(
        "address-findings-complete-code",
        port("address-findings", "code"),
        target("address-findings-complete", "code"),
      ),
      // Two producers into each `code` port below, on exclusive outlets of
      // has-findings: a clean report ships the reviewed branch, a complete Address Findings
      // ships its own commit.
      edge("clean-describe", port("has-findings", "code", "clean"), target("describe-pr", "code")),
      edge(
        "fixed-describe",
        port("address-findings-complete", "code", "complete"),
        target("describe-pr", "code"),
      ),
      edge("clean-pr", port("has-findings", "code", "clean"), target("pr", "code")),
      edge("fixed-pr", port("address-findings-complete", "code", "complete"), target("pr", "code")),
      edge("describe-pr-pr", port("describe-pr", "description"), target("pr", "description")),
    ],
    // plan 1 + reviewers 32 + consolidate 1 + address-findings 1 + describe-pr 1.
    limits: { maxAgentSessions: 36, maxConcurrentAgents: MULTI_REVIEW_MAX_REVIEWERS },
  };
}

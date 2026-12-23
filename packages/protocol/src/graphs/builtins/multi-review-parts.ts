/**
 * What the two orders of the Multi Review template share (`multi-review.ts`,
 * `multi-review-validate-first.ts`): the launch parameters, the roles, the
 * input, and the read-only panel with its consolidation. Browser-safe.
 */
import { MULTI_REVIEW_MAX_REVIEWERS } from "../../multi-review.js";
import type { GraphTemplateV1 } from "../template-model.js";

export const MULTI_REVIEW_PARAMETERS: NonNullable<GraphTemplateV1["parameters"]> = [
  {
    key: "autoAddressFindings",
    label: "Address Findings automatically",
    description:
      "Open Address Findings once consolidation reports issues or test coverage gaps. Saved default: off.",
    type: "boolean",
    default: false,
  },
  {
    key: "autoPr",
    label: "Open a pull request automatically",
    description:
      "Open the pull request after an Address Findings run that completes, or straight after a consolidated report with nothing to fix. Saved default: off.",
    type: "boolean",
    default: false,
  },
];

export const MULTI_REVIEW_ROLES: GraphTemplateV1["roles"] = [
  {
    key: "preparer",
    label: "Package preparation",
    multiplicity: "one",
    defaultsFrom: ["reviewPreparation", "review"],
  },
  {
    key: "reviewer",
    label: "Reviewer",
    description:
      "One position per reviewer, 1 to 32. Each position may carry a focus (lens) chosen with its model at launch; the prompt renders it after the reviewer's panel position.",
    multiplicity: "panel",
    maxPanel: MULTI_REVIEW_MAX_REVIEWERS,
    defaultsFrom: ["review", "review2", "additionalReviewers"],
  },
  {
    key: "consolidator",
    label: "Consolidation",
    description: "The preparation model unless the launch picks another.",
    multiplicity: "one",
    defaultsFrom: ["reviewPreparation", "review"],
  },
  {
    key: "addresser",
    label: "Address Findings",
    multiplicity: "one",
    defaultsFrom: ["addressFindings", "review"],
  },
  { key: "describer", label: "Pull request", multiplicity: "one", defaultsFrom: ["pr"] },
];

export const MULTI_REVIEW_TARGET_INPUT: GraphTemplateV1["inputs"] = [
  {
    name: "target",
    type: "workspace@1",
    label: "Branch to review",
    description: "The environment's branch, reviewed against its target branch.",
  },
];

export const MULTI_REVIEW_PANEL_NODES: GraphTemplateV1["nodes"] = [
  {
    id: "review",
    kind: "agent",
    label: "Review",
    description:
      "Each reviewer reads the sealed package in a read-only plan-mode turn and submits a structured report. A failed reviewer is carried to consolidation as a summary, not a blocker.",
    role: "reviewer",
    replicate: { over: "panel", role: "reviewer" },
    capabilities: { profile: "reviewer" },
    workspaceAccess: "read",
    prompt: { builtIn: "discovery-review" },
    inputs: [{ name: "package", type: "review-package@2", render: "file" }],
    outputs: [{ name: "report", type: "review-report@1" }],
  },
  {
    id: "consolidate",
    kind: "agent",
    label: "Consolidate",
    description:
      "Starts once every reviewer has settled and at least one report is usable. A read-only report turn that may make targeted reads; every consolidated finding cites the source finding IDs it merges, and the backend rejects IDs that do not exist.",
    role: "consolidator",
    capabilities: { profile: "reviewer" },
    workspaceAccess: "read",
    prompt: { builtIn: "consolidation" },
    inputs: [
      {
        name: "reports",
        type: "list<review-report@1>",
        render: "json-frame",
        collect: { wait: "all-settled", minSuccessful: 1, includeFailures: true },
      },
      { name: "package", type: "review-package@2", render: "file" },
    ],
    // `cite`, not `accountForAll`: today's contract checks that cited IDs
    // exist and lets the consolidator leave a source finding out.
    outputs: [{ name: "report", type: "review-report@1", provenance: "cite" }],
  },
];

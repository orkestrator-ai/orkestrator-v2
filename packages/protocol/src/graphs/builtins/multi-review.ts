/**
 * Multi Review described as a template (plan P1.8, D5, report §2.2, §9.1), in
 * its default order: prepare, review, Address Findings, test, pull request.
 * The older order, which validates before the reviewers, is
 * `multi-review-validate-first.ts`.
 *
 * The template describes what `review/service.ts` runs after Phase 0;
 * the flow keeps running there (`engine: "multi-review"`). Duplicating it gives
 * a user template for the graph runtime. Where the graph model cannot say what
 * the engine does, the template says the nearest thing and the difference is
 * recorded beside it and in docs/architecture/graphs.md (built-ins). The
 * backend's `apps/backend/src/core/graph/builtin-templates.test.ts` pins this file to the engine.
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
import { edge, paramIsTrue, port, reviewReportHasFindings, target } from "./support.js";

export { multiReviewValidateFirstTemplate } from "./multi-review-validate-first.js";

/**
 * The nodes that make up the review itself, up to the consolidated report. A
 * Multi Review on the graph runtime runs these on the graph; the service runs
 * the rest (`apps/backend/src/core/review/graph-engine.ts`).
 */
export const MULTI_REVIEW_REVIEW_NODES = ["plan", "package", "review", "consolidate"] as const;

/** The engine stage each node describes (`review/steps.ts` in the backend). */
export const MULTI_REVIEW_TEMPLATE_STAGES = Object.freeze({
  plan: "prepare",
  package: "seal",
  review: "reviewer",
  consolidate: "consolidate",
  "has-findings": "after-consolidation",
  "address-findings": "address-findings",
  "address-findings-complete": "after-fix",
  "ready-to-test": "after-fix",
  test: "test",
  tested: "after-test",
  "describe-pr": "pr",
  pr: "pr",
} as const);

export function multiReviewBuiltInTemplate(): GraphTemplateV1 {
  return {
    format: "orkestrator.graph",
    formatVersion: 1,
    id: "multi-review",
    revision: 2,
    name: "Multi Review",
    description:
      "Prepare and seal one review package, review it with a panel of read-only reviewers, consolidate their reports citing every source finding, then optionally address the findings, run the tests the change needs once, and open a pull request. Runs on the Multi Review engine.",
    engine: "multi-review",
    parameters: MULTI_REVIEW_PARAMETERS.map((parameter) => ({
      ...parameter,
      ...(parameter.key === "autoPr"
        ? {
            description:
              "Open the pull request once the tests the change needs have passed, after an Address Findings run that completes or a consolidated report with nothing to fix. Saved default: off.",
          }
        : {}),
    })),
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
        label: "Tested branch (clean)",
        description:
          "The reviewed branch, when the consolidated report has no findings and the tests passed.",
        required: false,
        from: port("tested", "code", "clean"),
      },
      {
        name: "fixed",
        type: "workspace@1",
        label: "Tested branch (fixed)",
        description:
          "The branch after Address Findings, when that run completed and the tests passed.",
        required: false,
        from: port("tested", "code", "fixed"),
      },
    ],
    workspace: { kind: "environment" },
    nodes: [
      {
        id: "plan",
        kind: "agent",
        label: "Prepare for review",
        description:
          "Commits relevant safe changes, then lists the tests the change needs. Nothing runs yet. A writable build-mode turn.",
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
        label: "Open review",
        description:
          "Seals the committed change into one immutable, hash-verified review package every reviewer shares, without running anything: the reviewers are told that no test has run yet.",
        action: "run-validation-and-seal",
        inputs: [{ name: "code", type: "workspace@1" }],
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
          "Today an ordinary interactive Address Findings tab that the user can talk to; it ends when its handoff turn finishes on its own, without running tests between fixes, and hands over the finished test list. Without automatic Address Findings nothing is tested until the user starts it or the Test step. Here it submits an Address Findings result.",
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
        description: "Only an Address Findings run that completed goes on to the tests.",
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
        id: "ready-to-test",
        kind: "gate",
        label: "Ready to test",
        description: "Joins the two ways out of the review, with or without fixes.",
        inputs: [{ name: "code", type: "workspace@1" }],
        branches: [
          { to: "code", when: { path: "code.headRef", op: "exists" }, label: "Ready to test" },
        ],
      },
      {
        id: "test",
        kind: "system",
        label: "Test",
        description:
          "The environment runs the listed tests once, on the finished commit. In the engine Address Findings finishes the list for the whole change and Orkestrator adds the tests that use the changed code and the project's own rules; a failure goes back to Address Findings when that is automatic, and only the tests the repair affects run again.",
        action: "run-validation",
        inputs: [
          { name: "plan", type: "validation-plan@2" },
          { name: "code", type: "workspace@1" },
        ],
        outputs: [
          { name: "results", type: "validation-results@1" },
          { name: "code", type: "workspace@1" },
        ],
      },
      {
        id: "tested",
        kind: "gate",
        label: "Tests passed?",
        description:
          "Only a change whose listed tests all passed goes on to the pull request. A failed, missing or unfinished result stops here.",
        inputs: [
          { name: "results", type: "validation-results@1" },
          { name: "report", type: "review-report@1" },
          { name: "code", type: "workspace@1" },
        ],
        branches: [
          {
            to: "fixed",
            when: {
              all: [
                { path: "results.state", op: "eq", value: "passed" },
                reviewReportHasFindings("report"),
              ],
            },
            label: "Passed after fixes",
          },
          {
            to: "clean",
            when: { path: "results.state", op: "eq", value: "passed" },
            label: "Passed, nothing to fix",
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
      // Two producers into ready-to-test.code, on exclusive outlets of
      // has-findings: a clean report tests the reviewed branch, a complete
      // Address Findings its own commit.
      edge("clean-test", port("has-findings", "code", "clean"), target("ready-to-test", "code")),
      edge(
        "fixed-test",
        port("address-findings-complete", "code", "complete"),
        target("ready-to-test", "code"),
      ),
      // The plan names the prepared commit; run-validation runs it on a later one.
      edge("plan-test-plan", port("plan", "plan"), target("test", "plan")),
      edge("ready-test-code", port("ready-to-test", "code", "code"), target("test", "code")),
      edge("test-tested-results", port("test", "results"), target("tested", "results")),
      edge("test-tested-code", port("test", "code"), target("tested", "code")),
      edge("consolidate-tested", port("consolidate", "report"), target("tested", "report")),
      // Two producers into each `code` port below, on exclusive outlets of
      // `tested`.
      edge("clean-describe", port("tested", "code", "clean"), target("describe-pr", "code")),
      edge("fixed-describe", port("tested", "code", "fixed"), target("describe-pr", "code")),
      edge("clean-pr", port("tested", "code", "clean"), target("pr", "code")),
      edge("fixed-pr", port("tested", "code", "fixed"), target("pr", "code")),
      edge("describe-pr-pr", port("describe-pr", "description"), target("pr", "description")),
    ],
    // plan 1 + reviewers 32 + consolidate 1 + address-findings 1 + describe-pr 1.
    limits: { maxAgentSessions: 36, maxConcurrentAgents: MULTI_REVIEW_MAX_REVIEWERS },
  };
}

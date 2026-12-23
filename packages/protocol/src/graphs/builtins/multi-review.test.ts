import { describe, expect, test } from "bun:test";
import { resolveMultiReviewSettings } from "../../agent-settings.js";
import { MULTI_REVIEW_MAX_REVIEWERS } from "../../multi-review.js";
import { multiReviewWorkEstimate } from "../../multi-review-launch.js";
import {
  isReviewerModelSelection,
  isReviewStepModelSelection,
  REVIEW_FANOUT_MAX_REVIEWERS,
} from "../../review-fanout.js";
import { compile, type GraphPlanAgentNode } from "../compile.js";
import { GRAPH_TEMPLATE_BOUNDS } from "../grammar.js";
import {
  MULTI_REVIEW_REVIEW_NODES,
  MULTI_REVIEW_TEMPLATE_STAGES,
  multiReviewBuiltInTemplate,
  multiReviewValidateFirstTemplate,
} from "./multi-review.js";

// The engine-side pins (steps, routing, turns, role defaults) are in
// apps/backend/src/core/graph/builtin-templates.test.ts.
describe.each([
  { order: "tests after the fixes", build: multiReviewBuiltInTemplate },
  { order: "validates before the review", build: multiReviewValidateFirstTemplate },
])("Multi Review template that $order ↔ the protocol's contract", ({ build }) => {
  const template = build();
  const plan = compile(template).plan!;

  test("the panel is today's reviewer panel, 1 to 32", () => {
    const reviewer = template.roles.find((role) => role.key === "reviewer")!;
    expect(reviewer.maxPanel).toBe(MULTI_REVIEW_MAX_REVIEWERS);
    expect(MULTI_REVIEW_MAX_REVIEWERS).toBe(REVIEW_FANOUT_MAX_REVIEWERS);
    expect(GRAPH_TEMPLATE_BOUNDS.maxBranches).toBe(REVIEW_FANOUT_MAX_REVIEWERS);
    const review = plan.nodes.find((node) => node.id === "review") as GraphPlanAgentNode;
    expect(review.fanOut).toEqual({ min: 1, max: MULTI_REVIEW_MAX_REVIEWERS });
  });

  test("auto-fix and auto-PR default to the saved settings' defaults", () => {
    const saved = resolveMultiReviewSettings({});
    const defaults = Object.fromEntries(
      template.parameters.map((parameter) => [parameter.key, parameter.default]),
    );
    expect(defaults).toEqual({ autoAddressFindings: saved.autoFix, autoPr: saved.autoPr });
  });

  test("the worst case runs the turns the launcher's work estimate counts", () => {
    const estimate = multiReviewWorkEstimate({
      reviewerCount: MULTI_REVIEW_MAX_REVIEWERS,
      autoAddressFindings: true,
      autoPr: true,
    });
    const turns =
      estimate.preparationTurns +
      estimate.reviewerTurns +
      estimate.consolidationTurns +
      estimate.fixTurns +
      estimate.prTurns;
    expect(compile(template).cost!.agentSessions.worst).toBe(turns);
    expect(template.limits.maxAgentSessions).toBe(turns);
  });

  test("a lens belongs to a reviewer position, chosen with its model", () => {
    const lens = { label: "Security", instruction: "Look for injection." };
    expect(isReviewerModelSelection({ agent: "claude", model: "opus", lens })).toBe(true);
    expect(isReviewStepModelSelection({ agent: "claude", model: "opus", lens })).toBe(false);
    // So the template replicates over the panel, not over a fixed lens list.
    const review = template.nodes.find((node) => node.id === "review");
    expect(review).toMatchObject({ replicate: { over: "panel", role: "reviewer" } });
  });
});

describe("the built-in Multi Review template", () => {
  const template = multiReviewBuiltInTemplate();

  test("each stage is described by the nodes the stage map names", () => {
    expect(new Set<string>(Object.values(MULTI_REVIEW_TEMPLATE_STAGES))).toEqual(
      new Set([
        "prepare",
        "seal",
        "reviewer",
        "consolidate",
        "after-consolidation",
        "address-findings",
        "after-fix",
        "test",
        "after-test",
        "pr",
      ]),
    );
  });

  test("the review's own nodes come first, and nothing in them runs a test", () => {
    const plan = compile(template).plan!;
    expect(plan.order.slice(0, MULTI_REVIEW_REVIEW_NODES.length)).toEqual([
      ...MULTI_REVIEW_REVIEW_NODES,
    ]);
    const seal = plan.nodes.find((node) => node.id === "package")!;
    expect(seal.inputs.map((port) => port.type)).toEqual(["workspace@1"]);
    const runners = plan.nodes.filter(
      (node) => node.kind === "system" && node.inputs.some(({ name }) => name === "plan"),
    );
    expect(runners.map((node) => node.id)).toEqual(["test"]);
  });
});

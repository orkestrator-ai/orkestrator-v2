/**
 * Pins the built-in templates (plan P1.8) to the engines they describe.
 *
 * Each test reads one fact from the engine (an exported table, constant or
 * decision function the engine itself uses) and the same fact from the
 * compiled template, and requires them to agree. A change to either side
 * alone fails here until the other says the same. The protocol-side pins
 * (bounds and defaults the protocol owns) are in
 * `packages/protocol/src/graphs/builtins/*.test.ts`.
 */
import { describe, expect, test } from "bun:test";
import { INTERACTIVE_AGENT_INTERACTION_POLICY } from "@orkestrator/protocol/agent-interactions";
import type { AgentSettingsTier } from "@orkestrator/protocol/agent-settings";
import { buildPipelineConfiguredDefaults } from "@orkestrator/protocol/build-pipeline-defaults";
import {
  executionModeForSessionPhase,
  MAX_BUILD_PIPELINE_ITERATIONS,
  MAX_BUILD_PIPELINE_REVIEWERS,
  stepKeyForSessionPhase,
  BUILD_PIPELINE_AGENTS,
  type BuildPipeline,
  type BuildStepConfig,
  type VerificationVerdict,
} from "@orkestrator/protocol/build-pipeline";
import { DEFAULT_PIPELINE_TEST_ORDER } from "@orkestrator/protocol/pipeline-test-order";
import type { MultiReviewWorkflow } from "@orkestrator/protocol/multi-review";
import {
  graphBuiltInTemplate,
  graphBuiltInTemplates,
  multiReviewValidateFirstTemplate,
  type GraphBuiltInTemplateId,
} from "@orkestrator/protocol/graphs/builtins";
import {
  compile,
  type CompiledGraphPlan,
  type GraphPlanAgentNode,
  type GraphPlanEdge,
  type GraphPlanNode,
} from "@orkestrator/protocol/graphs/compile";
import {
  evaluateGraphPredicate,
  filterGraphPredicateList,
} from "@orkestrator/protocol/graphs/predicates";
import type { GraphRole } from "@orkestrator/protocol/graphs/template";
import { graphBuiltInType } from "@orkestrator/protocol/graphs/types";
import type { StructuredReviewFindings } from "@orkestrator/protocol/structured-review";
import type { WorkflowResultKind } from "@orkestrator/protocol/workflow-results";
import {
  buildPipelineStage,
  buildPipelineStageTurn,
  DEFAULT_BUILD_PIPELINE_ITERATIONS,
  HANDOVER_RESULT_KIND,
  readsReviewPackage,
  TESTS_LATER_STAGES,
  type BuildPipelineStage,
  type BuildPipelineStageKey,
} from "../build-pipeline/stages.js";
import {
  executionModeOverrideForPhase,
  pullRequestNeedsConflictResolution,
  PULL_REQUEST_DETECTION_STATES,
  stageAfterReview,
  verificationPassed,
} from "../build-pipeline/service-helpers.js";
import { multiReviewDefaultRows } from "../coordinator/launch-defaults.js";
import {
  addressFindingsResultCompletes,
  consolidatedReportIsClean,
  multiReviewAutoAddressFindingsDue,
  queueAutoPr,
  queueCleanReviewAutoPr,
  queueTestedAutoPr,
} from "../review/auto-pr.js";
import {
  MULTI_REVIEW_INTERACTIVE_ADDRESS_FINDINGS,
  MULTI_REVIEW_REVIEWER_RESULT_KIND,
  MULTI_REVIEW_STAGE_KEYS,
  MULTI_REVIEW_STEP_TURNS,
  multiReviewStepResultKind,
} from "../review/steps.js";
import { REVIEW_RECONCILIATION_RESULT_JSON_SCHEMA } from "../review/prompts.js";
import { REVIEW_FANOUT_FAN_IN, reviewFanoutReviewerMode } from "../review/fanout.js";
import {
  RETIRED_LEGACY_STORES,
  retireLoopedReviewsMigration,
} from "../storage/retired-features.js";
import { STORAGE_MIGRATIONS } from "../storage/stores.js";
import {
  REVIEW_CONSOLIDATION_PROVENANCE,
  workflowResultJsonSchema,
} from "../workflows/result-contracts.js";

// ------------------------------------------------------------------ support

function builtIn(id: GraphBuiltInTemplateId) {
  const entry = graphBuiltInTemplate(id)!;
  const result = compile(entry.template);
  if (!result.plan) throw new Error(`The ${id} built-in does not compile`);
  return { ...entry, plan: result.plan };
}

function node(plan: CompiledGraphPlan, id: string): GraphPlanNode {
  const found = plan.nodes.find((entry) => entry.id === id);
  if (!found) throw new Error(`No node ${id}`);
  return found;
}

function agent(plan: CompiledGraphPlan, id: string): GraphPlanAgentNode {
  const found = node(plan, id);
  if (found.kind !== "agent") throw new Error(`${id} is not an agent node`);
  return found;
}

/** Nodes describing one engine stage, in plan order. */
function nodesFor(
  plan: CompiledGraphPlan,
  stages: Readonly<Record<string, string>>,
  stage: string,
) {
  return plan.order.filter((id) => stages[id] === stage);
}

/**
 * The engine result kind an output port stands for: a built-in type's own
 * kind, or `consolidated-review` for a report that cites its sources (the
 * consolidation contract: a review report plus provenance).
 */
function outputResultKind(port: { type: string; provenance?: string }): WorkflowResultKind | null {
  const kind = graphBuiltInType(port.type)?.resultKind ?? null;
  if (kind === "review-report" && port.provenance !== undefined) return "consolidated-review";
  return kind;
}

/** Every result kind an agent node submits. */
function nodeResultKinds(plan: CompiledGraphPlan, id: string): WorkflowResultKind[] {
  return node(plan, id)
    .outputs.map(outputResultKind)
    .filter((kind): kind is WorkflowResultKind => kind !== null);
}

/** How the compiled node may touch the workspace, in the engine's terms. */
function nodeTurn(plan: CompiledGraphPlan, id: string): BuildPipelineStage["turn"] {
  const entry = node(plan, id);
  if (entry.kind === "system") return "system";
  if (entry.kind !== "agent") throw new Error(`${id} has no turn`);
  if (entry.workspaceAccess === "write") return entry.capabilities.readOnly ? "read-only" : "write";
  return entry.capabilities.readOnly ? "read-only" : "guarded";
}

interface Route {
  params?: Record<string, unknown>;
  iteration?: number;
  /** Produced values by `node.port`; carried values by `carry.node.port`. */
  values?: Record<string, unknown>;
}

/** Applies an edge's transforms to a value (only the ones the built-ins use). */
function transformed(edge: GraphPlanEdge, value: unknown): unknown {
  let current = value;
  for (const step of edge.transform) {
    if (step.op === "flatten") {
      current = (current as Record<string, unknown>)[step.path] ?? [];
    } else if (step.op === "filter") {
      const filtered = filterGraphPredicateList(current, step.where);
      if (!filtered.ok) throw new Error(filtered.message);
      current = filtered.items;
    } else {
      throw new Error(`Transform ${step.op} is not simulated`);
    }
  }
  return current;
}

/**
 * Which nodes one pass over the plan runs: nodes in plan order, each when its
 * required inputs arrive (a gate's untaken outlet delivers nothing) and its
 * `when` holds; a gate takes its first true branch, else `otherwise`. Inside a
 * loop it simulates one iteration.
 */
function route(plan: CompiledGraphPlan, input: Route): Set<string> {
  const iteration = input.iteration ?? 1;
  const ran = new Set<string>();
  const taken = new Map<string, string | null>();
  const gateValues = new Map<string, Record<string, unknown>>();
  const edges = new Map(plan.edges.map((entry) => [entry.id, entry]));
  const live = (edge: GraphPlanEdge) => {
    if (edge.iterations === "first" && iteration !== 1) return false;
    if (edge.iterations === "later" && iteration === 1) return false;
    if ("input" in edge.from) return true;
    if (!ran.has(edge.from.node)) return false;
    return edge.from.outlet === undefined || taken.get(edge.from.node) === edge.from.outlet;
  };
  const valueOf = (edge: GraphPlanEdge) => {
    const from = edge.from;
    const raw =
      "input" in from
        ? (input.values?.[`input.${from.input}`] ?? {})
        : from.outlet !== undefined
          ? gateValues.get(from.node)?.[from.port]
          : (input.values?.[`${from.node}.${from.port}`] ?? {});
    return transformed(edge, raw);
  };
  for (const id of plan.order) {
    const entry = node(plan, id);
    const values: Record<string, unknown> = {};
    let ready = true;
    for (const port of entry.inputs) {
      const delivered = port.edges.map((edgeId) => edges.get(edgeId)!).filter(live);
      if (delivered.length > 0) values[port.name] = valueOf(delivered[0]!);
      else if (iteration > 1 && port.carries.length > 0) {
        values[port.name] = input.values?.[`carry.${id}.${port.name}`] ?? {};
      } else if (port.required) ready = false;
    }
    if (!ready) continue;
    const environment = { params: input.params ?? {}, run: { iteration }, values };
    if (entry.when && evaluateGraphPredicate(entry.when, environment).truth !== "true") continue;
    ran.add(id);
    if (entry.kind === "gate") {
      gateValues.set(id, values);
      const branch = entry.branches.find(
        (candidate) => evaluateGraphPredicate(candidate.when, environment).truth === "true",
      );
      taken.set(id, branch?.to ?? entry.otherwise ?? null);
    }
  }
  return ran;
}

function findings(issues: number, gaps: number): StructuredReviewFindings {
  return {
    issues: Array.from({ length: issues }, () => ({})),
    testCoverageGaps: Array.from({ length: gaps }, () => ({})),
  } as unknown as StructuredReviewFindings;
}

const FINDINGS = [findings(0, 0), findings(2, 0), findings(0, 1), findings(1, 1)];

/**
 * The template's reading of `defaultsFrom` (plan P1.1). A one-model role takes
 * the first action key with a usable saved platform; with none it runs on the
 * app's default agent (`unset`). A panel takes one position per action key, an
 * unset key falling back to the first position's source, then the
 * `additionalReviewers` entries, an unset entry falling back the same way.
 */
function roleSource(
  role: GraphRole,
  position: number,
  configured: ReadonlySet<string>,
  additional: ReadonlyArray<string | null>,
): string {
  const sources = role.defaultsFrom ?? [];
  const keys = sources.filter((source) => source !== "additionalReviewers");
  const resolved = (key: string | undefined) =>
    key !== undefined && configured.has(key) ? key : "unset";
  if (role.multiplicity === "one") return resolved(keys.find((key) => configured.has(key)));
  const first = resolved(keys[0]);
  if (position < keys.length) {
    return configured.has(keys[position]!) ? keys[position]! : first;
  }
  const extra = sources.includes("additionalReviewers")
    ? additional[position - keys.length]
    : undefined;
  return extra ?? first;
}

const ROLE_KEYS = [
  "review",
  "review2",
  "reviewPreparation",
  "addressFindings",
  "verify",
  "pr",
  "resolve",
] as const;

/** Saved settings where every configured source names its own model, `m-<source>`. */
function savedSettings(configured: readonly string[], additional: ReadonlyArray<string | null>) {
  const global: AgentSettingsTier = {
    actionDefaults: Object.fromEntries(
      configured.map((key) => [key, { platform: "codex", model: `m-${key}` }]),
    ),
    multiReview: {
      reviewerCount: 2 + additional.length,
      additionalReviewers: additional.map((entry) =>
        entry === null ? null : { platform: "codex" as const, model: `m-${entry}` },
      ),
    },
  };
  return global;
}

/** Which saved source a selection came from, by its model name. */
function sourceOf(selection: { model?: string } | undefined): string {
  return selection?.model?.replace(/^m-/, "") ?? "unset";
}

const SCENARIOS: Array<{ configured: string[]; additional: Array<string | null> }> = [
  { configured: [...ROLE_KEYS], additional: ["additional-1", "additional-2"] },
  { configured: ["review"], additional: [null, "additional-2"] },
  { configured: ["review", "verify", "reviewPreparation"], additional: [] },
];

// ---------------------------------------------------------------- the list

describe("built-in templates", () => {
  test("each compiles cleanly, may launch, and names its engine", () => {
    for (const entry of graphBuiltInTemplates()) {
      const result = compile(entry.template);
      expect({
        id: entry.id,
        diagnostics: result.diagnostics.filter((d) => d.severity !== "info"),
      }).toEqual({ id: entry.id, diagnostics: [] });
      expect(result.launchable).toBe(true);
      expect(entry.template.engine).toBe(entry.engine);
      expect(result.plan!.template.engine).toBe(entry.engine);
      // Every node describes an engine stage or decision.
      expect(Object.keys(entry.stages).sort()).toEqual(result.plan!.order.toSorted());
    }
  });

  test("Looped Review is the one retired engine", () => {
    // Its engine was removed: storage retires its records. Reviving the engine
    // means changing the built-in's status (and pinning it) as well.
    expect(RETIRED_LEGACY_STORES).toContain("looped-reviews");
    expect(STORAGE_MIGRATIONS).toContain(retireLoopedReviewsMigration);
    expect(graphBuiltInTemplates().map((entry) => [entry.id, entry.engineStatus])).toEqual([
      ["multi-review", "active"],
      ["build-pipeline", "active"],
      ["looped-review", "retired"],
    ]);
  });
});

// ------------------------------------------------------------ Multi Review

describe("Multi Review template ↔ multi-review-service", () => {
  const { plan, stages, template } = builtIn("multi-review");

  test("node set and stage order", () => {
    const described = plan.order
      .map((id) => stages[id]!)
      .filter((stage) => (MULTI_REVIEW_STAGE_KEYS as readonly string[]).includes(stage))
      .filter((stage, index, list) => list[index - 1] !== stage);
    expect(described).toEqual([...MULTI_REVIEW_STAGE_KEYS]);
  });

  test("result kinds per step", () => {
    // Preparation hands over the first test list. The graph's nearest value is
    // the plan the Test node runs after the fixes.
    expect(multiReviewStepResultKind("prepare", true)).toBe("implementation-handover");
    expect(nodeResultKinds(plan, "plan")).toEqual([MULTI_REVIEW_STEP_TURNS.prepare.result]);
    expect(nodeResultKinds(plan, "review")).toEqual([MULTI_REVIEW_REVIEWER_RESULT_KIND]);
    expect(nodeResultKinds(plan, "consolidate")).toEqual([
      MULTI_REVIEW_STEP_TURNS.consolidate.result,
    ]);
    expect(nodeResultKinds(plan, "address-findings")).toEqual([
      MULTI_REVIEW_STEP_TURNS["address-findings"].result,
    ]);
    expect(nodeResultKinds(plan, "describe-pr")).toEqual([]);
    // A consolidated report is a review report that cites its sources, under
    // today's provenance contract.
    expect(workflowResultJsonSchema("consolidated-review")).toEqual(
      graphBuiltInType("review-report@1")!.schema as never,
    );
    expect(node(plan, "consolidate").outputs[0]!.provenance).toBe(
      REVIEW_CONSOLIDATION_PROVENANCE.mode,
    );
  });

  test("profiles and read-only modes per step", () => {
    const sealed = { kind: "file" };
    expect(nodeTurn(plan, "plan")).toBe(
      MULTI_REVIEW_STEP_TURNS.prepare.readOnly ? "read-only" : "write",
    );
    expect(reviewFanoutReviewerMode(sealed)).toBe("plan");
    expect(nodeTurn(plan, "review")).toBe("read-only");
    expect(nodeTurn(plan, "consolidate")).toBe(
      MULTI_REVIEW_STEP_TURNS.consolidate.readOnly ? "read-only" : "write",
    );
    // Address Findings is an interactive build-mode tab the user can talk to.
    expect(MULTI_REVIEW_INTERACTIVE_ADDRESS_FINDINGS.mode).toBe("build");
    expect(nodeTurn(plan, "address-findings")).toBe("write");
    expect(agent(plan, "address-findings").askHuman).toBe(
      MULTI_REVIEW_INTERACTIVE_ADDRESS_FINDINGS.interactionPolicy ===
        INTERACTIVE_AGENT_INTERACTION_POLICY,
    );
    // Today's PR agent pushes; here a system node does (D12).
    expect(node(plan, "pr")).toMatchObject({ kind: "system", action: "open-pull-request" });
  });

  test("automatic Address Findings reads the sealed package's recorded validation", () => {
    // In the older order the engine's Address Findings carries the round's
    // recorded validation (multiReviewAddressFindingsValidationInstruction). The
    // graph node gets what the package records, in this order that nothing ran,
    // through the built-in's package input.
    const address = agent(plan, "address-findings");
    expect(address.prompt).toEqual({ builtIn: "address-findings" });
    const packagePort = address.inputs.find((port) => port.name === "package");
    expect(packagePort?.type).toBe("review-package@2");
    const feeds = plan.edges.filter(
      (entry) => entry.to.node === "address-findings" && entry.to.port === "package",
    );
    expect(feeds.map((entry) => entry.from)).toEqual([{ node: "package", port: "package" }]);
  });

  test("fan-out bounds and fan-in policy", () => {
    expect(agent(plan, "review").fanOut).toEqual({ min: 1, max: MAX_BUILD_PIPELINE_REVIEWERS });
    const reports = node(plan, "consolidate").inputs.find((port) => port.name === "reports")!;
    expect(reports.collect).toEqual({ ...REVIEW_FANOUT_FAN_IN });
  });

  test("Address Findings, the tests and the pull request follow the engine's decisions", () => {
    for (const autoFix of [false, true]) {
      for (const autoPr of [false, true]) {
        for (const report of FINDINGS) {
          for (const state of ["passed", "failed", "incomplete"] as const) {
            const workflow = {
              autoAddressFindings: autoFix,
              autoPr,
              consolidatedReport: report,
              testing: {
                order: "after-fixes",
                outcome: state === "passed" ? "passed" : "blocked",
              },
            } as MultiReviewWorkflow;
            const clean = consolidatedReportIsClean(workflow);
            const fixes = multiReviewAutoAddressFindingsDue(workflow);
            // With findings and no automatic Address Findings, nothing is
            // tested until the user starts something.
            const tests = clean || fixes;
            workflow.phase = fixes ? "interactive" : "ready";
            if (tests) queueTestedAutoPr(workflow);
            const ran = route(plan, {
              params: { autoAddressFindings: autoFix, autoPr },
              values: {
                "plan.code": { headRef: "1" },
                "consolidate.report": report,
                "address-findings.result": { complete: true },
                "address-findings.code": { headRef: "2" },
                "test.results": { state },
              },
            });
            expect({
              fix: ran.has("address-findings"),
              test: ran.has("test"),
              pr: ran.has("pr"),
              description: ran.has("describe-pr"),
            }).toEqual({
              fix: fixes,
              test: tests,
              pr: workflow.autoPrLaunch?.state === "pending",
              description: workflow.autoPrLaunch?.state === "pending",
            });
          }
        }
      }
    }
  });

  test("the older order: auto Address Findings and auto-PR routing", () => {
    const older = compile(multiReviewValidateFirstTemplate()).plan!;
    for (const autoFix of [false, true]) {
      for (const autoPr of [false, true]) {
        for (const report of FINDINGS) {
          for (const complete of [false, true]) {
            const workflow = {
              autoAddressFindings: autoFix,
              autoPr,
              consolidatedReport: report,
            } as MultiReviewWorkflow;
            const fixes = multiReviewAutoAddressFindingsDue(workflow);
            if (!fixes) queueCleanReviewAutoPr(workflow);
            else if (addressFindingsResultCompletes({ complete })) queueAutoPr(workflow);
            const engine = { fix: fixes, pr: workflow.autoPrLaunch?.state === "pending" };
            const ran = route(older, {
              params: { autoAddressFindings: autoFix, autoPr },
              values: { "consolidate.report": report, "address-findings.result": { complete } },
            });
            expect({
              autoFix,
              autoPr,
              report,
              complete,
              fix: ran.has("address-findings"),
              pr: ran.has("pr"),
            }).toEqual({
              autoFix,
              autoPr,
              report,
              complete,
              ...engine,
            });
            expect(ran.has("describe-pr")).toBe(engine.pr);
          }
        }
      }
    }
  });

  test("role defaults follow the Multi Review button's saved rows", () => {
    const roles = new Map(template.roles.map((role) => [role.key, role]));
    for (const { configured, additional } of SCENARIOS) {
      const global = savedSettings(configured, additional);
      const rows = multiReviewDefaultRows(
        { tiers: { global }, global, enabledAgentPlatforms: ["codex"] },
        [],
      );
      const set = new Set(configured);
      expect({
        reviewers: rows.reviewers.map(sourceOf),
        preparer: sourceOf(rows.reviewModel),
        addresser: sourceOf(rows.addressFindingsModel),
      }).toEqual({
        reviewers: rows.reviewers.map((_, index) =>
          roleSource(roles.get("reviewer")!, index, set, additional),
        ),
        preparer: roleSource(roles.get("preparer")!, 0, set, additional),
        addresser: roleSource(roles.get("addresser")!, 0, set, additional),
      });
      // Consolidation uses the preparation model unless the launch picks one.
      expect(roles.get("consolidator")!.defaultsFrom).toEqual(roles.get("preparer")!.defaultsFrom);
    }
  });
});

// ---------------------------------------------------------- Build Pipeline

describe("Build Pipeline template ↔ build-pipeline supervisor", () => {
  const { plan, stages, template } = builtIn("build-pipeline");
  const loop = plan.loops.find(({ id }) => id === "rounds")!;

  /** The commits the review left, whichever way it went. */
  const REVIEWED = {
    "build.code": { headRef: "a".repeat(40) },
    "address-findings.code": { headRef: "b".repeat(40) },
  };

  function stageOf(id: string): BuildPipelineStage | undefined {
    const key = stages[id];
    return TESTS_LATER_STAGES.find((stage) => stage.key === key);
  }

  test("describes the order a project without a saved choice runs", () => {
    expect(DEFAULT_PIPELINE_TEST_ORDER).toBe("after-fixes");
    // One review, before the rounds: a rejection goes back to Fix, not to Review.
    expect(
      TESTS_LATER_STAGES.filter(({ round }) => round === "every").map(({ key }) => key),
    ).toEqual(["validation", "verify"]);
    expect(TESTS_LATER_STAGES.map(({ key }) => key)).not.toContain("preparation");
  });

  test("node set: every stage of a panel run is described", () => {
    const described = new Set(Object.values(stages));
    for (const stage of TESTS_LATER_STAGES) expect(described).toContain(stage.key);
  });

  test("stage order and loop membership", () => {
    const next = new Map<string, string[]>();
    for (const entry of plan.edges) {
      if ("input" in entry.from) continue;
      next.set(entry.from.node, [...(next.get(entry.from.node) ?? []), entry.to.node]);
    }
    const reachesLoop = (id: string): boolean => {
      const seen = new Set<string>();
      const queue = [...(next.get(id) ?? [])];
      while (queue.length > 0) {
        const current = queue.shift()!;
        if (loop.members.includes(current)) return true;
        if (seen.has(current)) continue;
        seen.add(current);
        queue.push(...(next.get(current) ?? []));
      }
      return false;
    };
    const round = (id: string): BuildPipelineStage["round"] =>
      loop.laterOnly.includes(id)
        ? "later"
        : loop.members.includes(id)
          ? "every"
          : reachesLoop(id)
            ? "before"
            : "after";
    for (const id of plan.order) {
      const stage = stageOf(id);
      if (stage) expect({ id, round: round(id) }).toEqual({ id, round: stage.round });
    }
    // Within each part of a run, nodes meet the stages in table order.
    const order = (ids: readonly string[]) =>
      ids
        .map((id) => stageOf(id)?.key)
        .filter((key): key is BuildPipelineStageKey => key !== undefined)
        .filter((key, index, list) => list[index - 1] !== key);
    for (const part of ["before", "every", "later", "after"] as const) {
      expect(order(plan.order.filter((id) => stageOf(id)?.round === part))).toEqual(
        TESTS_LATER_STAGES.filter((stage) => stage.round === part).map((stage) => stage.key),
      );
    }
  });

  test("result kinds per stage, for a panel run", () => {
    // Known gap: every turn that writes code hands over a test list, which a
    // graph has no checker for. There an agent plans the run instead (`prepare`).
    for (const key of ["build", "address-findings", "rework"]) {
      expect(TESTS_LATER_STAGES.find((stage) => stage.key === key)!.result).toBe(
        HANDOVER_RESULT_KIND,
      );
    }
    const inGraph: Record<string, WorkflowResultKind[]> = {
      build: [],
      rework: [],
      "address-findings": ["address-findings-result"],
      prepare: ["validation-plan"],
    };
    for (const id of plan.order) {
      const stage = stageOf(id);
      if (!stage || node(plan, id).kind !== "agent") continue;
      const expected = inGraph[id] ?? (stage.result === null ? [] : [stage.result]);
      expect({ id, kinds: nodeResultKinds(plan, id) }).toEqual({ id, kinds: expected });
    }
    expect(node(plan, "consolidate").outputs[0]!.provenance).toBe(
      REVIEW_CONSOLIDATION_PROVENANCE.mode,
    );
  });

  test("profiles and read-only modes per stage", () => {
    for (const id of plan.order) {
      const stage = stageOf(id);
      const entry = node(plan, id);
      if (!stage || (entry.kind !== "agent" && entry.kind !== "system")) continue;
      if (stage.key === "pr" || (stage.key === "resolve-conflicts" && entry.kind === "system")) {
        // The pipeline's PR session publishes, and post-publication conflict
        // resolution pushes. Agent nodes never push (D12): the agent only
        // describes or commits, and a system node does the side effect.
        expect(stage.turn).toBe("write");
        if (entry.kind === "agent") expect(nodeTurn(plan, id)).toBe("read-only");
        else expect(["open-pull-request", "push-branch"]).toContain(entry.action);
        continue;
      }
      // The agent that plans a graph's test run stands in for the list check.
      if (id === "prepare") {
        expect(stage.turn).toBe("system");
        continue;
      }
      // Sealing the change is part of opening Review, and recording criteria
      // part of Verify's bookkeeping.
      if (entry.kind === "system" && stage.turn !== "system") continue;
      expect({ id, turn: nodeTurn(plan, id) }).toEqual({ id, turn: stage.turn });
    }
    // The engine side of those turns.
    for (const phase of [
      "build",
      "review",
      "address-findings",
      "verify",
      "rework",
      "pr",
      "resolve-conflicts",
    ] as const) {
      for (const agentName of BUILD_PIPELINE_AGENTS) {
        expect(executionModeForSessionPhase(phase, agentName)).toBe("build");
      }
    }
    expect(executionModeOverrideForPhase("addressing-findings")).toBe("build");
    const withPackage = { reviewPackage: { kind: "file" } } as unknown as BuildPipeline;
    expect(readsReviewPackage(withPackage, "review")).toBe(true);
    expect(readsReviewPackage(withPackage, "verify")).toBe(false);
    expect(reviewFanoutReviewerMode(withPackage.reviewPackage)).toBe("plan");
    expect(buildPipelineStageTurn(buildPipelineStage("consolidation"))).toEqual({
      mode: "plan",
      readOnly: true,
    });
  });

  test("routing after review", () => {
    for (const report of FINDINGS) {
      const values = { "consolidate.report": report, ...REVIEWED };
      const ran = route(plan, { values });
      expect({
        report,
        address: ran.has("address-findings"),
        test: ran.has("test"),
        verify: ran.has("verify"),
      }).toEqual({
        report,
        address: stageAfterReview(report).sessionPhase === "address-findings",
        test: true,
        verify: true,
      });
    }
  });

  test("routing after Verify: the ship gate is the engine's rule; the loop stops on complete", () => {
    const criterion = (status: "passed" | "failed" | "not-checked") => ({
      id: "ac-1",
      status,
      evidence: "checked",
    });
    const verdicts: VerificationVerdict[] = [
      { complete: true, rationale: "ok", acceptanceCriteria: [] },
      { complete: true, rationale: "ok", acceptanceCriteria: [criterion("passed")] },
      { complete: true, rationale: "ok", acceptanceCriteria: [criterion("not-checked")] },
      { complete: true, rationale: "no", acceptanceCriteria: [criterion("failed")] },
      { complete: false, rationale: "no", acceptanceCriteria: [criterion("passed")] },
      { complete: false, rationale: "no", acceptanceCriteria: [] },
      { complete: true, rationale: "legacy" },
    ];
    const loopStops: VerificationVerdict[] = [];
    for (const verdict of verdicts) {
      const ships = route(plan, {
        values: { "consolidate.report": findings(0, 0), ...REVIEWED, "verify.verdict": verdict },
      }).has("pr");
      expect({ verdict, ships }).toEqual({ verdict, ships: verificationPassed(verdict) });
      const stops =
        evaluateGraphPredicate(loop.until, { values: { "verify.verdict": verdict } }).truth ===
        "true";
      if (stops !== verificationPassed(verdict)) loopStops.push(verdict);
    }
    // Known gap: predicates cannot look inside a list (item 104), so a
    // complete verdict with a failed criterion ends the loop here, where the
    // engine runs another round; the ship gate still refuses it.
    expect(loopStops).toEqual([verdicts[3]!]);
  });

  test("Fix runs from the second round", () => {
    expect(loop.laterOnly).toEqual(nodesFor(plan, stages, "rework"));
    const values = { "consolidate.report": findings(0, 0), ...REVIEWED };
    expect(route(plan, { iteration: 1, values }).has("rework")).toBe(false);
    expect(route(plan, { iteration: 2, values }).has("rework")).toBe(true);
  });

  test("routing after the PR stage: conflicts open conflict resolution", () => {
    expect(
      (template.types ?? []).find((type) => type.name === "pull-request-state")!.schema,
    ).toMatchObject({
      properties: { state: { enum: [...PULL_REQUEST_DETECTION_STATES, "unpublished"] } },
    });
    const publication = plan.loops.find((item) => item.id === "publication");
    expect(publication).toMatchObject({
      members: ["pr", "has-conflicts", "resolve"],
      maxIterations: 3,
      until: { path: "pr.state.state", op: "neq", value: "unpublished" },
    });
    const passed = { complete: true, rationale: "ok", acceptanceCriteria: [] };
    for (const hasMergeConflicts of [true, false, null]) {
      const ran = route(plan, {
        values: {
          "consolidate.report": findings(0, 0),
          ...REVIEWED,
          "verify.verdict": passed,
          "pr.state": { url: "u", state: "open", hasMergeConflicts },
        },
      });
      const engine = pullRequestNeedsConflictResolution({ hasMergeConflicts });
      expect({ hasMergeConflicts, resolve: ran.has("resolve"), push: ran.has("push") }).toEqual({
        hasMergeConflicts,
        resolve: engine,
        push: engine,
      });
    }
  });

  test("iteration bounds and reviewer caps", () => {
    expect(loop.maxIterations).toBe(DEFAULT_BUILD_PIPELINE_ITERATIONS);
    expect(loop.maxIterations).toBeLessThanOrEqual(MAX_BUILD_PIPELINE_ITERATIONS);
    expect(agent(plan, "review").fanOut).toEqual({ min: 1, max: MAX_BUILD_PIPELINE_REVIEWERS });
    const reports = node(plan, "consolidate").inputs.find((port) => port.name === "reports")!;
    expect(reports.collect).toEqual({ ...REVIEW_FANOUT_FAN_IN });
  });

  test("nodes share a role exactly when their stages share a step's settings and instructions", () => {
    // A later Fix runs under Build's step; planning a graph's test run and
    // consolidation share the preparation step; each reviewer reads its own
    // `reviewers` entry.
    const settingsOf = (stage: BuildPipelineStage) =>
      stage.key === "validation" || stage.key === "consolidation"
        ? "reviewPreparation"
        : stage.key === "review"
          ? "reviewers"
          : stepKeyForSessionPhase(stage.session!.phase);
    const agents = plan.order.filter((id) => node(plan, id).kind === "agent");
    for (const a of agents) {
      for (const b of agents) {
        expect({
          a,
          b,
          sameRole: agent(plan, a).role === agent(plan, b).role,
        }).toEqual({ a, b, sameRole: settingsOf(stageOf(a)!) === settingsOf(stageOf(b)!) });
      }
    }
  });

  test("role defaults follow the saved build defaults", () => {
    const roles = new Map(template.roles.map((role) => [role.key, role]));
    for (const { configured, additional } of SCENARIOS) {
      const defaults = buildPipelineConfiguredDefaults(
        { global: savedSettings(configured, additional) },
        ["codex"],
      );
      const set = new Set(configured);
      const source = (step: BuildStepConfig | undefined) => sourceOf(step);
      expect({
        reviewers: defaults.reviewers.map(source),
        preparer: source(defaults.reviewPreparation),
        addresser: source(defaults.steps["address-findings"]),
        verifier: source(defaults.steps.verify),
        describer: source(defaults.steps.pr),
        resolver: source(defaults.steps["resolve-conflicts"]),
      }).toEqual({
        reviewers: defaults.reviewers.map((_, index) =>
          roleSource(roles.get("reviewer")!, index, set, additional),
        ),
        preparer: roleSource(roles.get("preparer")!, 0, set, additional),
        addresser: roleSource(roles.get("addresser")!, 0, set, additional),
        verifier: roleSource(roles.get("verifier")!, 0, set, additional),
        describer: roleSource(roles.get("describer")!, 0, set, additional),
        resolver: roleSource(roles.get("resolver")!, 0, set, additional),
      });
    }
    // Build has no action default: it is the pipeline's own agent.
    expect(roles.get("builder")!.defaultsFrom).toBeUndefined();
  });
});

// ----------------------------------------------------------- Looped Review

describe("Looped Review template ↔ what remains of its engine", () => {
  const { template } = builtIn("looped-review");

  test("the reconciliation type is the review-reconciliation result kind's schema", () => {
    const reconciliation = template.types!.find((type) => type.name === "review-reconciliation")!;
    expect(reconciliation.schema).toEqual(REVIEW_RECONCILIATION_RESULT_JSON_SCHEMA as never);
    expect(workflowResultJsonSchema("review-reconciliation")).toBeDefined();
  });
});

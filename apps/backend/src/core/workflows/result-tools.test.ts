import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verificationCriterionResults } from "@orkestrator/protocol/build-pipeline";
import { parseFeaturePlannerState } from "@orkestrator/protocol/feature-planning";
import { safeParseStructuredReviewReport } from "@orkestrator/protocol/structured-review";
import type { StructuredReviewReport } from "@orkestrator/protocol/structured-review";
import {
  WORKFLOW_RESULT_KINDS,
  WORKFLOW_RESULT_MAX_REJECTIONS,
} from "@orkestrator/protocol/workflow-results";
import {
  validateWorkflowJsonSchema,
  validateWorkflowResult,
  workflowResultJsonSchema,
} from "./result-contracts.js";
import { WorkflowResultService } from "./result-service.js";

/** Whether a registered tool's input schema (a Standard Schema) accepts `value`. */
function parses(schema: unknown, value: unknown): boolean {
  const result = (
    schema as { "~standard": { validate: (value: unknown) => { issues?: unknown } } }
  )["~standard"].validate(value);
  return !result.issues;
}

const report: StructuredReviewReport = {
  reviewScope: {
    targetBranch: "main",
    baseRef: "origin/main...HEAD",
    commit: null,
    filesReviewed: [],
    filesSkipped: [],
    filesLeftUncommitted: [],
    commandsRun: [],
    commandsNotRun: [],
    limitations: ["Could not run the integration suite."],
  },
  whatChanged: {
    overview: "No change.",
    before: "Before.",
    after: "After.",
    keyCodeChanges: [],
    userImpact: "None.",
  },
  riskProfile: { changeTypes: [], riskAreas: [], overallRisk: "low", reasoning: "Low." },
  testResults: { total: 0, passed: 0, failed: 0, notRun: 0, failures: [] },
  strengths: [],
  issues: [],
  testCoverageGaps: [],
  verdict: { ready: "no", reasoning: "The suite did not run." },
  summaryOfChange: "No change.",
  reviewSummary: "No high-confidence issues were found.",
};

describe("workflow result contract validation", () => {
  test("every kind exposes a model-facing schema", () => {
    for (const kind of WORKFLOW_RESULT_KINDS) {
      const schema = workflowResultJsonSchema(kind);
      expect(schema).toBeTruthy();
      expect(Object.keys(schema as Record<string, unknown>).length).toBeGreaterThan(0);
    }
  });

  test("a valid result for every kind is accepted with no diagnostics", () => {
    const valid: Record<string, unknown> = {
      "feature-plan-state": { phase: "collecting", title: "Feature", summary: "Summary." },
      "story-refinement": {
        storyId: "story-1",
        title: "Story",
        description: "Description.",
        acceptanceCriteria: ["Criterion"],
      },
      "review-report": report,
      "consolidated-review": report,
      "verification-result": { complete: false, rationale: "Validation did not pass." },
    };
    for (const [kind, value] of Object.entries(valid)) {
      expect(validateWorkflowResult(kind as (typeof WORKFLOW_RESULT_KINDS)[number], value)).toEqual(
        [],
      );
    }
  });

  test("a current turn accepting a legacy verdict exposes omitted criteria as not checked", () => {
    const verdict = { complete: true, rationale: "Verification finished." };
    expect(validateWorkflowResult("verification-result", verdict)).toEqual([]);
    expect(
      verificationCriterionResults([{ id: "ac-9", text: "Must be verified" }], verdict),
    ).toEqual([
      { id: "ac-9", status: "not-checked", evidence: "Verify did not report on this criterion." },
    ]);
  });

  test("an explicit negative outcome is a valid result, not a rejection", () => {
    expect(
      validateWorkflowResult("verification-result", {
        complete: false,
        rationale: "Two checks failed.",
      }),
    ).toEqual([]);
    const negative = validateWorkflowResult("review-report", report);
    expect(negative).toEqual([]);
  });

  test("placeholder narrative fields are rejected for every final result shape", () => {
    const cases = [
      ["feature-plan-state", { phase: "collecting", title: "probe", summary: "" }, "$.title"],
      [
        "story-refinement",
        {
          storyId: "story-1",
          title: "probe",
          description: "Final description.",
          acceptanceCriteria: ["Criterion"],
        },
        "$.title",
      ],
      [
        "validation-plan",
        { headRef: "a".repeat(40), commands: [], limitations: ["probe"] },
        "$.limitations[0]",
      ],
      [
        "review-preparation",
        { validation: [], uncommittedFiles: [], limitations: ["This is a probe."] },
        "$.limitations[0]",
      ],
      ["review-report", { ...report, reviewSummary: "probe" }, "$.reviewSummary"],
      [
        "address-findings-result",
        {
          complete: true,
          summary: "probe",
          filesChanged: [],
          commandsRun: [],
          notes: [],
          limitations: [],
        },
        "$.summary",
      ],
      ["verification-result", { complete: true, rationale: "probe" }, "$.rationale"],
      [
        "pr-result",
        { status: "created", url: "https://github.com/org/repo/pull/1", summary: "probe" },
        "$.summary",
      ],
    ] as const;

    for (const [kind, value, path] of cases) {
      expect(validateWorkflowResult(kind, value)).toContainEqual(
        expect.objectContaining({ path, code: "placeholder_value" }),
      );
    }
  });

  test("placeholder matching is whole-field and leaves ordinary prose unchanged", () => {
    const legitimate = {
      ...report,
      whatChanged: {
        ...report.whatChanged,
        overview: "The test harness now rejects a placeholder before accepting the report.",
      },
      reviewScope: {
        ...report.reviewScope,
        limitations: ["A sample project was unavailable, so the integration suite was not run."],
      },
      reviewSummary: "The placeholder guard is covered by focused tests.",
    };
    expect(validateWorkflowResult("review-report", legitimate)).toEqual([]);

    const nestedProbe = {
      ...report,
      reviewScope: { ...report.reviewScope, limitations: ["placeholder only"] },
    };
    expect(validateWorkflowResult("review-report", nestedProbe)).toContainEqual(
      expect.objectContaining({
        path: "$.reviewScope.limitations[0]",
        code: "placeholder_value",
      }),
    );
  });

  test("filler used to shrink a payload past a failing call is rejected as a placeholder", () => {
    const shrunk = {
      ...report,
      whatChanged: { ...report.whatChanged, overview: "x", before: "x", after: "x" },
      summaryOfChange: "XX",
      reviewSummary: "x",
    };
    const issues = validateWorkflowResult("review-report", shrunk);
    expect(issues.map((issue) => issue.path)).toEqual(
      expect.arrayContaining([
        "$.whatChanged.overview",
        "$.whatChanged.before",
        "$.whatChanged.after",
        "$.summaryOfChange",
        "$.reviewSummary",
      ]),
    );
    expect(issues.every((issue) => issue.code === "placeholder_value")).toBe(true);
    // A longer value that merely starts with the letter is ordinary prose.
    expect(
      validateWorkflowResult("review-report", {
        ...report,
        reviewSummary: "x-axis labels reviewed",
      }),
    ).toEqual([]);
  });

  test("wrong types, unknown properties, and enum confusion are reported by path", () => {
    const issues = validateWorkflowResult("feature-plan-state", {
      phase: "stories ",
      title: 12,
      summary: "",
      unexpected: true,
    });
    const paths = issues.map((issue) => issue.path);
    expect(paths).toContain("$.phase");
    expect(paths).toContain("$.unexpected");
    expect(issues.some((issue) => issue.code === "invalid_enum")).toBe(true);
    expect(issues.some((issue) => issue.code === "unknown_field")).toBe(true);
  });

  test("a missing required field is reported rather than defaulted", () => {
    const issues = validateWorkflowResult("story-refinement", {
      storyId: "story-1",
      title: "Story",
    });
    expect(issues.some((issue) => issue.path === "$.description")).toBe(true);
    expect(issues.every((issue) => issue.code === "missing_field")).toBe(true);
  });

  test("diagnostics stay bounded in count and per-issue length", () => {
    const wide: Record<string, unknown> = {
      phase: "collecting",
      title: "T",
      summary: "S",
    };
    for (let index = 0; index < 200; index += 1) wide[`extra${index}`] = index;
    const issues = validateWorkflowResult("feature-plan-state", wide);
    expect(issues.length).toBeLessThanOrEqual(32);
    for (const issue of issues) {
      expect(issue.path.length).toBeLessThanOrEqual(256);
      expect(issue.message.length).toBeLessThanOrEqual(512);
    }
  });

  test("excessive nesting is refused instead of walked", () => {
    let deep: unknown = "leaf";
    for (let index = 0; index < 64; index += 1) deep = { nested: deep };
    const schema = {
      type: "object",
      properties: { nested: {} },
    } as const;
    let deepSchema: Record<string, unknown> = { type: "object", properties: {} };
    let cursor = deepSchema;
    for (let index = 0; index < 64; index += 1) {
      const next: Record<string, unknown> = { type: "object", properties: {} };
      (cursor.properties as Record<string, unknown>).nested = next;
      cursor = next;
    }
    void schema;
    const issues = validateWorkflowJsonSchema(deepSchema, deep);
    expect(issues.some((issue) => issue.code === "too_deep")).toBe(true);
  });

  test("a legacy tagged payload and a tool payload accept the same domain result", () => {
    const value = {
      phase: "stories",
      title: "Feature",
      summary: "Summary.",
      stories: [
        { id: "s1", title: "Story", description: "Description.", acceptanceCriteria: ["One"] },
      ],
    };
    const tagged = `prose\n<feature_planner_state>\n${JSON.stringify(value)}\n</feature_planner_state>`;
    expect(validateWorkflowResult("feature-plan-state", value)).toEqual([]);
    expect(parseFeaturePlannerState(tagged)).toEqual(
      parseFeaturePlannerState(
        `<feature_planner_state>${JSON.stringify(value)}</feature_planner_state>`,
      ),
    );
  });

  test("accepting a report does not rewrite its limitations, verdict, or confidence", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "ork-workflow-result-tools-"));
    try {
      const service = new WorkflowResultService(dataDir);
      const resultKey = crypto.randomUUID();
      const scope = { environmentId: "env-1", projectId: "project-1" };
      await service.prepare({ resultKey, kind: "review-report", ...scope, provider: "codex" });
      const submission = await service.submit(scope, resultKey, report);
      expect(submission.ok).toBe(true);
      const stored = await service.structured<StructuredReviewReport>(resultKey);
      if (!stored?.ok) throw new Error("Expected an accepted report");
      // Acceptance stores the model's judgment verbatim. Nothing here may
      // normalize a limitation away or soften a negative verdict.
      expect(stored.value).toEqual(report);
      expect(stored.value.reviewScope.limitations).toEqual([
        "Could not run the integration suite.",
      ]);
      expect(stored.value.verdict).toEqual({ ready: "no", reasoning: "The suite did not run." });
      expect(safeParseStructuredReviewReport(stored.value).success).toBe(true);
      service.closeStorage();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("workflow result context fencing", () => {
  let dataDir: string;
  let service: WorkflowResultService;
  const scope = { environmentId: "env-1", projectId: "project-1" };

  beforeEach(async () => {
    dataDir = await mkdtemp(join(tmpdir(), "ork-workflow-result-tools-"));
    service = new WorkflowResultService(dataDir);
  });

  afterEach(async () => {
    service.closeStorage();
    await rm(dataDir, { recursive: true, force: true });
  });

  test("a consolidated finding citing an unknown source is rejected", async () => {
    const resultKey = crypto.randomUUID();
    await service.prepare({
      resultKey,
      kind: "consolidated-review",
      ...scope,
      provider: "claude",
      context: { type: "consolidated-review", sources: { "reviewer-1:0": "issue" } },
    });
    const invented = {
      ...report,
      issues: [
        {
          severity: "medium",
          title: "Invented",
          description: "Cites a source that no reviewer produced.",
          location: "src/a.ts",
          recommendation: "None.",
          confidence: "medium",
          reviewSourceIds: ["reviewer-9:4"],
        },
      ],
    };
    const rejected = await service.submit(scope, resultKey, invented);
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) {
      expect(rejected.error.code).toBe("invalid_result");
      expect(rejected.error.nextAction).toBe("correct");
    }
  });

  test("an obvious consolidated-review probe is rejected before it can become authoritative", async () => {
    const resultKey = crypto.randomUUID();
    await service.prepare({
      resultKey,
      kind: "consolidated-review",
      ...scope,
      provider: "cursor",
      context: { type: "consolidated-review", sources: { "reviewer-1:0": "issue" } },
    });
    const probe = {
      ...report,
      whatChanged: {
        overview: "probe",
        before: "probe",
        after: "probe",
        keyCodeChanges: [],
        userImpact: "probe",
      },
      riskProfile: { ...report.riskProfile, reasoning: "probe" },
      verdict: { ready: "yes", reasoning: "probe" },
      summaryOfChange: "probe",
      reviewSummary: "probe",
    };

    const validation = await service.validate(scope, resultKey, probe);
    expect(validation).toMatchObject({
      ok: false,
      error: {
        code: "invalid_result",
      },
    });
    expect(
      !validation.ok &&
        validation.error.issues?.some((issue) => issue.code === "placeholder_value"),
    ).toBe(true);
    expect(await service.submit(scope, resultKey, probe)).toMatchObject({
      ok: false,
      error: { code: "invalid_result" },
    });
    expect(await service.projection(resultKey)).toBe("correcting");
  });

  test("a review-report probe is rejected without requiring consolidation context", async () => {
    const resultKey = crypto.randomUUID();
    await service.prepare({
      resultKey,
      kind: "review-report",
      ...scope,
      provider: "cursor",
    });
    const probe = { ...report, reviewSummary: "probe" };

    expect(await service.submit(scope, resultKey, probe)).toMatchObject({
      ok: false,
      error: {
        code: "invalid_result",
        issues: [expect.objectContaining({ path: "$.reviewSummary", code: "placeholder_value" })],
      },
    });
    expect(await service.projection(resultKey)).toBe("correcting");
  });

  test("a submission with no accepted slot is denied rather than fabricated", async () => {
    const denied = await service.submit(scope, crypto.randomUUID(), { phase: "collecting" });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe("capability_denied");
  });

  test("status for an unknown key reports absence without recommending redispatch", async () => {
    expect(await service.status(scope, crypto.randomUUID())).toBeNull();
  });
});

describe("result tools on one attempt's connection", () => {
  test("attempt-scoped tools turn a different result key into correctable feedback before service access", async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const server = {
      registerTool(
        name: string,
        _meta: unknown,
        handler: (args: Record<string, unknown>) => Promise<unknown>,
      ) {
        handlers.set(name, handler);
      },
    };
    let serviceCalls = 0;
    const workflowResults = {
      async validate() {
        serviceCalls += 1;
        return { ok: true, valid: true };
      },
      async submit() {
        serviceCalls += 1;
        return { ok: true, lifecycle: "accepted" };
      },
      async status() {
        serviceCalls += 1;
        return null;
      },
    };
    let findingCalls = 0;
    const findings = {
      accepts() {
        return true;
      },
      async report() {
        findingCalls += 1;
        return { ok: true, findingId: "f-1", duplicate: false, provisionalCount: 1, limit: 10 };
      },
    };
    const boundKey = crypto.randomUUID();
    // The slip that stranded a real run: one digit of the key mistyped.
    const mistyped = `${boundKey.slice(0, -1)}${boundKey.endsWith("0") ? "1" : "0"}`;
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    registerWorkflowResultTools(
      server as never,
      workflowResults as never,
      {
        environmentId: "env-1",
        projectId: "project-1",
        workflowResultKey: boundKey,
        kind: "review-report",
      },
      findings as never,
    );
    const calls: Array<[string, Record<string, unknown>]> = [
      ["validate_workflow_result", { resultKey: mistyped, result: report }],
      ["submit_review_report", { resultKey: mistyped, result: report }],
      ["get_workflow_result_status", { resultKey: mistyped }],
    ];
    for (const [name, args] of calls) {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`missing ${name}`);
      expect(await handler(args)).toMatchObject({
        isError: true,
        structuredContent: {
          ok: false,
          error: {
            code: "invalid_result",
            nextAction: "correct",
            message: expect.stringContaining(boundKey),
            issues: [{ path: "$.resultKey", code: "result_key_mismatch" }],
          },
        },
      });
    }
    const reportFinding = handlers.get("report_finding");
    if (!reportFinding) throw new Error("missing report_finding");
    expect(await reportFinding({ resultKey: mistyped, finding: {} })).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: {
          code: "invalid_finding",
          nextAction: "correct",
          message: expect.stringContaining(boundKey),
        },
      },
    });
    expect(serviceCalls).toBe(0);
    expect(findingCalls).toBe(0);
  });

  test("status reports unavailability and storage failure", async () => {
    const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
    const server = {
      registerTool(
        name: string,
        _meta: unknown,
        handler: (args: Record<string, unknown>) => Promise<unknown>,
      ) {
        handlers.set(name, handler);
      },
    };
    let fail = false;
    const workflowResults = {
      async status() {
        if (fail) throw new Error("disk full");
        return null;
      },
    };
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    registerWorkflowResultTools(server as never, workflowResults as never, {
      environmentId: "env-1",
      projectId: "project-1",
      workflowResultKey: "known-key",
      kind: "review-report",
    });
    const status = handlers.get("get_workflow_result_status");
    if (!status) throw new Error("missing status tool");
    expect(await status({ resultKey: "known-key" })).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "result_status_unavailable" } },
    });
    fail = true;
    expect(await status({ resultKey: "known-key" })).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "storage_unavailable" } },
    });
  });

  test("a wrong key for a finding stops that tool, not the review or its report", async () => {
    type Handler = (args: Record<string, unknown>) => Promise<unknown>;
    const dataDir = await mkdtemp(join(tmpdir(), "ork-finding-key-limit-"));
    const service = new WorkflowResultService(dataDir);
    try {
      const scope = { environmentId: "env-1", projectId: "project-1" };
      const workflowResultKey = crypto.randomUUID();
      await service.prepare({
        ...scope,
        resultKey: workflowResultKey,
        kind: "review-report",
        provider: "claude",
      });
      const handlers = new Map<string, Handler>();
      const { registerWorkflowResultTools } = await import("./result-tools.js");
      registerWorkflowResultTools(
        {
          registerTool(name: string, _meta: unknown, handler: Handler) {
            handlers.set(name, handler);
          },
        } as never,
        service,
        { ...scope, workflowResultKey, kind: "review-report" },
        { accepts: () => true, report: async () => ({ ok: true }) } as never,
      );
      const wrong = { resultKey: crypto.randomUUID(), finding: {}, result: report };
      const actions: string[] = [];
      for (let call = 0; call <= WORKFLOW_RESULT_MAX_REJECTIONS; call += 1) {
        const answer = (await handlers.get("report_finding")!(wrong)) as {
          structuredContent: { error: { nextAction: string } };
        };
        actions.push(answer.structuredContent.error.nextAction);
      }
      expect(actions).toEqual([
        ...Array.from({ length: WORKFLOW_RESULT_MAX_REJECTIONS }, () => "correct"),
        "continue",
      ]);
      // The report's own corrections are counted apart.
      expect(await handlers.get("submit_review_report")!(wrong)).toMatchObject({
        structuredContent: { error: { nextAction: "correct" } },
      });
    } finally {
      service.closeStorage();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});

describe("committing a submission by validated digest", () => {
  type Handler = (args: Record<string, unknown>) => Promise<{
    isError?: true;
    structuredContent?: Record<string, unknown>;
  }>;
  type Registration = {
    meta: { inputSchema: { safeParse(value: unknown): { success: boolean } } };
    handler: Handler;
  };

  async function register() {
    const registrations = new Map<string, Registration>();
    const server = {
      registerTool(name: string, meta: Registration["meta"], handler: Handler) {
        registrations.set(name, { meta, handler });
      },
    };
    const resultKey = crypto.randomUUID();
    const calls: Array<{ method: string; args: unknown[] }> = [];
    const workflowResults = {
      async submit(...args: unknown[]) {
        calls.push({ method: "submit", args });
        return { ok: true, lifecycle: "accepted" };
      },
      async submitValidated(...args: unknown[]) {
        calls.push({ method: "submitValidated", args });
        return { ok: true, lifecycle: "accepted" };
      },
    };
    const scope = {
      environmentId: "env-1",
      projectId: "project-1",
      workflowResultKey: resultKey,
      kind: "review-report" as const,
    };
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    registerWorkflowResultTools(server as never, workflowResults as never, scope);
    const submit = registrations.get("submit_review_report");
    if (!submit) throw new Error("missing submission tool");
    return { submit, resultKey, calls, scope };
  }

  const digest = "a".repeat(64);

  test("a digest commits the held payload without a result", async () => {
    const { submit, resultKey, calls, scope } = await register();
    expect(parses(submit.meta.inputSchema, { resultKey, validatedDigest: digest })).toBe(true);
    expect(await submit.handler({ resultKey, validatedDigest: digest })).toMatchObject({
      structuredContent: { ok: true },
    });
    expect(calls).toEqual([{ method: "submitValidated", args: [scope, resultKey, digest] }]);
  });

  test("a full result still commits as before", async () => {
    const { submit, resultKey, calls } = await register();
    expect(await submit.handler({ resultKey, result: report })).toMatchObject({
      structuredContent: { ok: true },
    });
    expect(calls.map((call) => call.method)).toEqual(["submit"]);
  });

  test("neither or both is correctable feedback and never reaches the service", async () => {
    const { submit, resultKey, calls } = await register();
    for (const args of [{ resultKey }, { resultKey, result: report, validatedDigest: digest }]) {
      expect(await submit.handler(args)).toMatchObject({
        isError: true,
        structuredContent: {
          ok: false,
          error: {
            code: "invalid_result",
            nextAction: "correct",
            message: "Provide exactly one of `result` or `validatedDigest`.",
          },
        },
      });
    }
    expect(calls).toHaveLength(0);
  });

  test("a malformed digest is rejected by the published schema", async () => {
    const { submit, resultKey } = await register();
    for (const validatedDigest of ["short", "A".repeat(64), `${"a".repeat(63)}z`]) {
      expect(parses(submit.meta.inputSchema, { resultKey, validatedDigest })).toBe(false);
    }
  });
});

describe("result tools load up front and name the field at fault", () => {
  const alwaysLoad = { "anthropic/alwaysLoad": true };

  test("every result tool lists anthropic/alwaysLoad", async () => {
    const metas = new Map<string, unknown>();
    const server = {
      registerTool(name: string, config: { _meta?: unknown }) {
        metas.set(name, config._meta);
      },
    };
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    const scope = { environmentId: "env-1", projectId: "project-1" };
    const findings = { accepts: () => true, report: async () => ({ ok: true }) };
    registerWorkflowResultTools(
      server as never,
      {} as never,
      { ...scope, workflowResultKey: crypto.randomUUID(), kind: "review-report" },
      findings as never,
    );
    expect([...metas.keys()].sort()).toEqual([
      "get_workflow_result_status",
      "report_finding",
      "submit_review_report",
      "validate_workflow_result",
    ]);
    metas.clear();
    registerWorkflowResultTools(server as never, {} as never, {
      ...scope,
      workflowResultKey: crypto.randomUUID(),
      kind: "consolidated-review",
    });
    expect(metas.has("submit_consolidated_review")).toBe(true);
    for (const meta of metas.values()) expect(meta).toEqual(alwaysLoad);
  });

  test("a validation tool says what it leaves behind, and is read-only when that is nothing", async () => {
    type ToolConfig = { description?: string; annotations?: { readOnlyHint?: boolean } };
    const tools = new Map<string, ToolConfig>();
    const server = {
      registerTool: (name: string, config: ToolConfig) => void tools.set(name, config),
    } as never;
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    const scope = { environmentId: "env-1", projectId: "project-1" };
    const validation = () => tools.get("validate_workflow_result")!;
    for (const [kind, remembers] of [
      ["address-findings-result", true],
      ["implementation-handover", true],
      ["review-report", false],
      ["verification-result", false],
    ] as const) {
      tools.clear();
      registerWorkflowResultTools(server, {} as never, {
        ...scope,
        workflowResultKey: crypto.randomUUID(),
        kind,
      });
      expect(validation().annotations?.readOnlyHint).toBe(!remembers);
      expect(validation().description!.includes("is remembered")).toBe(remembers);
      expect(validation().description!.includes("or changing workflow state")).toBe(!remembers);
      expect(validation().description).toContain("consuming a correction attempt");
    }
  });

  test("a refused consolidated report names each field at fault before reaching the service", async () => {
    const { McpServer } = await import("@modelcontextprotocol/server");
    const { callToolInProcess } = await import("../mcp-in-process.js");
    const { CONSOLIDATED_REVIEW_EXAMPLE } = await import("../review/consolidation-example.js");
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    const resultKey = crypto.randomUUID();
    let serviceCalls = 0;
    const workflowResults = {
      async submit() {
        serviceCalls += 1;
        return { ok: true, lifecycle: "accepted" };
      },
    };
    const factory = () => {
      const server = new McpServer({ name: "result-tools-test", version: "1.0.0" });
      registerWorkflowResultTools(server, workflowResults as never, {
        environmentId: "env-1",
        projectId: "project-1",
        workflowResultKey: resultKey,
        kind: "consolidated-review",
      });
      return server;
    };
    // The misses real consolidation runs made: an extra scope key, a missing
    // top-level object, and a null where a string belongs.
    const { testResults: _omitted, ...rest } = structuredClone(CONSOLIDATED_REVIEW_EXAMPLE);
    const result = {
      ...rest,
      reviewScope: { ...rest.reviewScope, reviewers: 3 },
      issues: [{ ...rest.issues[0]!, symbol: null }],
    };
    const refused = await callToolInProcess(factory, "submit_consolidated_review", {
      resultKey,
      result,
    });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain(
      "$.reviewScope.reviewers: Field is not allowed. Allowed fields here: targetBranch, baseRef,",
    );
    expect(refused.text).toContain("$.testResults: Required field is missing");
    expect(refused.text).toContain("$.issues[0].symbol: Expected string, received null");
    expect(refused.text).not.toContain("must NOT have additional properties");
    expect(serviceCalls).toBe(0);
    const accepted = await callToolInProcess(factory, "submit_consolidated_review", {
      resultKey,
      result: CONSOLIDATED_REVIEW_EXAMPLE,
    });
    expect(accepted.isError).toBe(false);
    expect(serviceCalls).toBe(1);
  });

  test("the alwaysLoad key reaches the client in tools/list", async () => {
    const { McpServer, createMcpHandler } = await import("@modelcontextprotocol/server");
    const { registerWorkflowResultTools } = await import("./result-tools.js");
    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: "result-tools-list-test", version: "1.0.0" });
        registerWorkflowResultTools(server, {} as never, {
          environmentId: "env-1",
          projectId: "project-1",
          workflowResultKey: crypto.randomUUID(),
          kind: "consolidated-review",
        });
        return server;
      },
      { legacy: "stateless" },
    );
    try {
      const response = await handler.fetch(
        new Request("http://in-process.invalid/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      const text = await response.text();
      const body = text.trimStart().startsWith("{")
        ? text
        : text
            .split(/\r?\n/)
            .find((line) => line.startsWith("data:"))!
            .slice(5);
      const listed = (JSON.parse(body) as { result: { tools: Array<Record<string, unknown>> } })
        .result.tools;
      expect(listed.map((tool) => [tool.name, tool._meta])).toEqual([
        ["validate_workflow_result", alwaysLoad],
        ["submit_consolidated_review", alwaysLoad],
        ["get_workflow_result_status", alwaysLoad],
      ]);
    } finally {
      await handler.close();
    }
  });
});
